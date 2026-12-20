import { fetchWithRetry } from "../lib/retry.js";
import { waitForBazarrApiReady } from "./bazarr.js";

// Bazarr+ 2.8+ loads subtitle providers from the Subtitle Hub (seeded from the
// image's signed catalog floor on first boot for providers in enabled_providers,
// or installed on demand through the REST API).
//
// Lifecycle guarantees:
// 1. Respect user decisions: rows in state "removed" are never reinstalled, and
//    already-active providers are not force-enabled or reconfigured on update.
// 2. Host-wide FlareSolverr: arrstack injects FLARESOLVERR_URL on Bazarr+, so we
//    do NOT stamp per-provider flaresolverr_url onto opensubtitles (which would
//    override the host-wide setting and overwrite user edits).
// 3. Deterministic catalog selection: exclude blocked/incompatible entries and
//    prefer official/trusted catalog sources over third-party catalogs.
// 4. Complete password confirmation: lazily authenticate and confirm for both
//    form and basic auth modes, retry once on expired 600s confirm_password 403,
//    and stop immediately on wrong-password 403 or 429 rate-limit responses.

export interface ProviderHubTarget {
  id: string;
}

// The migrated default set. podnapisi is intentionally absent (retired).
// opensubtitles, embeddedsubtitles, and yifysubtitles work without login;
// opensubtitlescom and addic7ed are installed ready for the user's credentials
// in Bazarr+ Subtitle Hub -> My Providers.
export function providerHubTargets(): ProviderHubTarget[] {
  return [
    { id: "opensubtitles" },
    { id: "embeddedsubtitles" },
    { id: "yifysubtitles" },
    { id: "opensubtitlescom" },
    { id: "addic7ed" },
  ];
}

export interface ProviderHubOptions {
  apiKey: string;
  // Retained as optional for backwards-compatible callers; host-wide
  // FLARESOLVERR_URL in compose now supplies FlareSolverr without overwriting
  // per-provider overrides.
  flaresolverrUrl?: string;
  // "install" provisions missing defaults (and enables providers it installs);
  // "update" preserves user-disabled and user-removed providers.
  mode?: "install" | "update";
  // Admin credentials for Bazarr+ 2.8+ password confirmation required by
  // POST /api/provider-hub/installations (form or basic auth).
  username?: string;
  password?: string;
  base?: string;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
  readyTimeoutMs?: number;
  readyIntervalMs?: number;
  log?: (msg: string) => void;
}

interface CatalogEntry {
  source?: string;
  source_name?: string;
  provider_id?: string;
  version?: string;
  manifest?: unknown;
  trusted?: boolean;
  blocked?: boolean;
  blocked_reason?: string | null;
  compatible?: boolean;
  installable?: boolean;
  install_refusal?: string | null;
}

interface ProviderRow {
  provider_id?: string;
  id?: string;
  state?: string;
  enabled?: boolean;
  last_error?: string | null;
}

type AuthMode = "form" | "basic";

// Per-request timeout so a wedged Bazarr+ cannot hang an unattended run.
const REQ_TIMEOUT_MS = 15_000;
// POST /installations queues a job (202) on Bazarr+ 2.8+, or blocks while
// building the venv on older builds. Keep a generous timeout for both.
const INSTALL_TIMEOUT_MS = 180_000;

function compareSemver(a: string | undefined, b: string | undefined): number {
  const pa = (a ?? "0").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = (b ?? "0").split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return (a ?? "").localeCompare(b ?? "");
}

function isOfficialEntry(entry: CatalogEntry): boolean {
  if (entry.source === "official") return true;
  if (entry.trusted === true) return true;
  const m = entry.manifest as { source?: { trusted?: boolean } } | undefined;
  return m?.source?.trusted === true;
}

function isEligibleEntry(entry: CatalogEntry): boolean {
  if (entry.blocked === true) return false;
  if (entry.blocked_reason) return false;
  if (entry.compatible === false) return false;
  if (entry.installable === false) return false;
  if (entry.install_refusal) return false;
  return true;
}

// Deterministically select the best eligible catalog entry per provider_id:
// 1. Exclude blocked/incompatible entries.
// 2. Prefer official/trusted catalog sources over community/third-party entries.
// 3. Break ties by highest version, then source id, never by array ordering.
export function selectCatalogEntries(entries: CatalogEntry[]): Map<string, CatalogEntry> {
  const best = new Map<string, CatalogEntry>();
  for (const entry of entries) {
    if (!entry.provider_id || !isEligibleEntry(entry)) continue;
    const existing = best.get(entry.provider_id);
    if (!existing) {
      best.set(entry.provider_id, entry);
      continue;
    }
    const existingOfficial = isOfficialEntry(existing);
    const candidateOfficial = isOfficialEntry(entry);
    if (candidateOfficial && !existingOfficial) {
      best.set(entry.provider_id, entry);
      continue;
    }
    if (existingOfficial && !candidateOfficial) continue;
    const verCmp = compareSemver(entry.version, existing.version);
    if (verCmp > 0) {
      best.set(entry.provider_id, entry);
    } else if (verCmp === 0 && (entry.source ?? "").localeCompare(existing.source ?? "") < 0) {
      best.set(entry.provider_id, entry);
    }
  }
  return best;
}

export async function configureBazarrProviderHub(opts: ProviderHubOptions): Promise<void> {
  const base = opts.base ?? "http://localhost:6767";
  const log = opts.log ?? (() => {});
  const mode = opts.mode ?? "install";
  const headers: Record<string, string> = {
    "X-API-KEY": opts.apiKey,
    "Content-Type": "application/json",
  };
  const timeoutMs = opts.pollTimeoutMs ?? 120_000;
  const intervalMs = opts.pollIntervalMs ?? 3000;
  const targets = providerHubTargets();

  // Readiness gate: wait past DB migrations until /api/system/status returns 200.
  await waitForBazarrApiReady(base, opts.apiKey, opts.readyTimeoutMs, opts.readyIntervalMs);

  const catRes = await fetchWithRetry(`${base}/api/provider-hub/catalog`, {
    headers,
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
  });
  if (!catRes.ok) throw new Error(`catalog returned ${catRes.status}`);
  const catalog = (await catRes.json()) as { entries?: CatalogEntry[] };
  const catalogById = selectCatalogEntries(catalog.entries ?? []);

  // Session state for lazily establishing/renewing password confirmation.
  let confirmedHeaders: Record<string, string> | null = null;
  let authFailedReason: string | null = null;

  const obtainConfirmedHeaders = async (
    authMode: AuthMode,
    forceRenew = false,
  ): Promise<Record<string, string>> => {
    if (authFailedReason) {
      throw new Error(authFailedReason);
    }
    if (!forceRenew && confirmedHeaders) {
      return confirmedHeaders;
    }
    if (!opts.username || !opts.password) {
      return headers;
    }
    try {
      const authExtra = await establishConfirmedSession(
        base,
        opts.apiKey,
        opts.username,
        opts.password,
        authMode,
      );
      confirmedHeaders = { ...headers, ...authExtra };
      return confirmedHeaders;
    } catch (err) {
      const msg = (err as Error).message;
      // Stop attempting login/confirm on bad credentials or rate limit so we
      // never burn Bazarr's 5-attempts-per-5-minutes IP lockout across providers.
      if (msg.includes("403") || msg.includes("429")) {
        authFailedReason = msg;
      }
      throw err;
    }
  };

  const postInstallWithConfirm = async (
    installBody: Record<string, unknown>,
  ): Promise<Response> => {
    // Send with cached confirmed headers if already established, otherwise try
    // X-API-KEY alone first. Bazarr+ returns 202 directly when auth is off (or
    // on pre-2.8 builds), and returns 403 { code: "confirm_password", auth_type }
    // without consuming login rate-limit budget when form/basic confirmation is
    // needed or when the 600s confirmation window expired.
    let res = await fetch(`${base}/api/provider-hub/installations`, {
      method: "POST",
      headers: confirmedHeaders ?? headers,
      body: JSON.stringify(installBody),
      signal: AbortSignal.timeout(INSTALL_TIMEOUT_MS),
    });

    if (res.status === 403 && opts.username && opts.password) {
      const parsed = await tryParseConfirmRefusal(res);
      if (parsed) {
        const reportedMode: AuthMode = parsed.authType === "basic" ? "basic" : "form";
        const renewed = await obtainConfirmedHeaders(reportedMode, true);
        res = await fetch(`${base}/api/provider-hub/installations`, {
          method: "POST",
          headers: renewed,
          body: JSON.stringify(installBody),
          signal: AbortSignal.timeout(INSTALL_TIMEOUT_MS),
        });
      }
    }
    return res;
  };

  for (const target of targets) {
    try {
      const rows = await listProviderRows(base, headers);
      const existing = rows.get(target.id);

      // Respect explicit user removal: never reinstall a provider the user
      // deliberately removed.
      if (existing && existing.state === "removed") {
        log(`Provider Hub: ${target.id} was removed by user; preserving choice`);
        continue;
      }

      const alreadyActive =
        existing !== undefined &&
        (existing.state === undefined || existing.state === "active");

      if (alreadyActive) {
        // In update mode, never re-enable user-disabled providers or touch config.
        // In install mode, only enable if explicitly disabled (fresh 2.8+ boots
        // already seed enabled_providers as active + enabled).
        if (mode === "update" || existing.enabled !== false) {
          log(`Provider Hub: ${target.id} already installed`);
          continue;
        }
        const patch = await fetch(`${base}/api/provider-hub/providers/${target.id}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ enabled: true }),
          signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
        });
        if (!patch.ok) throw new Error(`enable returned ${patch.status}`);
        log(`Provider Hub: ${target.id} enabled`);
        continue;
      }

      // Not yet installed (or previously failed): install from the official catalog.
      const entry = catalogById.get(target.id);
      const installBody = buildInstallPayload(entry);
      if (!installBody) {
        log(`Provider Hub: ${target.id} is not in the catalog; skipping`);
        continue;
      }

      const res = await postInstallWithConfirm(installBody);
      if (!res.ok) throw new Error(`install returned ${res.status}`);
      await waitForInstalled(base, headers, target.id, timeoutMs, intervalMs);

      const patch = await fetch(`${base}/api/provider-hub/providers/${target.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ enabled: true }),
        signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
      });
      if (!patch.ok) throw new Error(`enable returned ${patch.status}`);
      log(`Provider Hub: ${target.id} installed + enabled`);
    } catch (err) {
      log(
        `Provider Hub: could not set up ${target.id} (${(err as Error).message}); ` +
          `install it later from Bazarr+ Subtitle Hub, My Providers`,
      );
    }
  }
}

function buildInstallPayload(entry: CatalogEntry | undefined): Record<string, unknown> | null {
  if (!entry) return null;
  if (entry.source && entry.provider_id && entry.version) {
    return {
      source: entry.source,
      provider_id: entry.provider_id,
      version: entry.version,
    };
  }
  if (entry.manifest !== undefined) {
    return { manifest: entry.manifest };
  }
  return null;
}

async function tryParseConfirmRefusal(
  res: Response,
): Promise<{ authType?: string } | null> {
  try {
    const body = (await res.clone().json()) as { code?: string; auth_type?: string };
    if (body && body.code === "confirm_password") {
      return { authType: body.auth_type };
    }
  } catch {
    // Non-JSON 403
  }
  return null;
}

function extractCookies(res: Response, jar: Map<string, string>): void {
  const rawList: string[] =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : (() => {
          const single = res.headers.get("set-cookie");
          return single ? [single] : [];
        })();
  for (const header of rawList) {
    const pair = header.split(";")[0]?.trim();
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

function formatCookieHeader(jar: Map<string, string>): string | null {
  if (jar.size === 0) return null;
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function basicAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf-8").toString("base64")}`;
}

// Bazarr+ 2.8+ gates POST /api/provider-hub/installations behind
// @require_password_confirmation when form or basic auth is enabled:
// - form auth: POST /api/system/account (action=login) -> cookie, then
//   POST /api/system/account/confirm -> confirmed session cookie.
// - basic auth: POST /api/system/account/confirm with Authorization: Basic ->
//   confirmed session cookie, plus Authorization: Basic on gated requests.
// - auth disabled: /api/system/account returns 500 ("Unknown authentication type");
//   return empty headers so the caller proceeds with X-API-KEY alone.
async function establishConfirmedSession(
  base: string,
  apiKey: string,
  username: string,
  password: string,
  mode: AuthMode,
): Promise<Record<string, string>> {
  const jar = new Map<string, string>();
  const extraHeaders: Record<string, string> = {};

  if (mode === "basic") {
    const authHeader = basicAuthHeader(username, password);
    extraHeaders.Authorization = authHeader;
    const confirmBody = new URLSearchParams({ username, password });
    const confirmRes = await fetch(`${base}/api/system/account/confirm`, {
      method: "POST",
      headers: {
        "X-API-KEY": apiKey,
        Authorization: authHeader,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: confirmBody.toString(),
      signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
    });
    if (confirmRes.status === 500) {
      // Auth is disabled in Bazarr+; X-API-KEY alone is accepted.
      return {};
    }
    if (!confirmRes.ok) {
      throw new Error(`Bazarr basic password confirmation returned ${confirmRes.status}`);
    }
    extractCookies(confirmRes, jar);
    const cookie = formatCookieHeader(jar);
    if (cookie) extraHeaders.Cookie = cookie;
    return extraHeaders;
  }

  const loginBody = new URLSearchParams({
    action: "login",
    username,
    password,
  });
  const loginRes = await fetch(`${base}/api/system/account`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: loginBody.toString(),
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
  });
  if (loginRes.status === 500) {
    // Auth is disabled in Bazarr+ (auth.type is None); no session needed.
    return {};
  }
  if (!loginRes.ok) {
    throw new Error(`Bazarr form login returned ${loginRes.status}`);
  }
  extractCookies(loginRes, jar);

  const cookieAfterLogin = formatCookieHeader(jar);
  const confirmHeaders: Record<string, string> = {
    "X-API-KEY": apiKey,
    "Content-Type": "application/x-www-form-urlencoded",
  };
  if (cookieAfterLogin) confirmHeaders.Cookie = cookieAfterLogin;

  const confirmBody = new URLSearchParams({ username, password });
  const confirmRes = await fetch(`${base}/api/system/account/confirm`, {
    method: "POST",
    headers: confirmHeaders,
    body: confirmBody.toString(),
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
  });
  if (!confirmRes.ok) {
    throw new Error(`Bazarr password confirmation returned ${confirmRes.status}`);
  }
  extractCookies(confirmRes, jar);
  const finalCookie = formatCookieHeader(jar);
  if (finalCookie) extraHeaders.Cookie = finalCookie;
  return extraHeaders;
}

async function listProviderRows(
  base: string,
  headers: Record<string, string>,
): Promise<Map<string, ProviderRow>> {
  const r = await fetch(`${base}/api/provider-hub/providers`, {
    headers,
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`list providers returned ${r.status}`);
  const j = (await r.json()) as { data?: ProviderRow[] };
  const map = new Map<string, ProviderRow>();
  for (const row of j.data ?? []) {
    const id = row.provider_id ?? row.id;
    if (id) map.set(id, row);
  }
  return map;
}

async function waitForInstalled(
  base: string,
  headers: Record<string, string>,
  id: string,
  timeoutMs: number,
  intervalMs: number,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const row = (await listProviderRows(base, headers)).get(id);
      if (row) {
        if (row.state === undefined || row.state === "active") return;
        if (row.state === "failed") {
          throw new Error(
            row.last_error ? `install failed: ${row.last_error}` : "install job failed",
          );
        }
      }
    } catch (err) {
      if ((err as Error).message.startsWith("install ")) throw err;
      // Transient error while the hub downloads the bundle / builds the venv.
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`install did not finish within ${Math.round(timeoutMs / 1000)}s`);
}
