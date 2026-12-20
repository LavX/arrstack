import { fetchWithRetry } from "../lib/retry.js";
import { waitForBazarrApiReady } from "./bazarr.js";

// Bazarr+ 2.8+ loads subtitle providers from the Subtitle Hub (seeded from the
// image's signed catalog floor on first boot for providers in enabled_providers,
// or installed on demand through the REST API). This wires the installer's
// default set:
// 1. Wait for /api/system/status (past DB migrations).
// 2. Fetch GET /api/provider-hub/catalog and GET /api/provider-hub/providers.
// 3. For any target not yet active, establish a form session + password
//    confirmation (required by Bazarr+ 2.8+ @require_password_confirmation on
//    POST /api/provider-hub/installations), queue the install by
//    { source, provider_id, version } (falling back to { manifest } on older
//    Bazarr+), and poll until the installation becomes active.
// 4. PATCH /api/provider-hub/providers/<id> to enable and configure it.
// Idempotent (skips already-active installs) and best-effort (a per-provider
// failure warns and never aborts install/update).

export interface ProviderHubTarget {
  id: string;
  config?: Record<string, unknown>;
}

// The migrated default set. podnapisi is intentionally absent (retired).
// opensubtitles carries the FlareSolverr fallback endpoint when FlareSolverr is
// enabled; the two credential providers (opensubtitlescom, addic7ed) are
// enabled and left unconfigured for the user to fill in via Bazarr+ Settings.
export function providerHubTargets(flaresolverrUrl: string): ProviderHubTarget[] {
  const trimmedFlare = flaresolverrUrl.trim();
  return [
    trimmedFlare
      ? { id: "opensubtitles", config: { flaresolverr_url: trimmedFlare } }
      : { id: "opensubtitles" },
    { id: "embeddedsubtitles" },
    { id: "yifysubtitles" },
    { id: "opensubtitlescom" },
    { id: "addic7ed" },
  ];
}

export interface ProviderHubOptions {
  apiKey: string;
  flaresolverrUrl: string;
  // Admin credentials for Bazarr+ 2.8+ form login + password confirmation
  // required by POST /api/provider-hub/installations. Only used when a target
  // provider is not already active (e.g. upgrades or non-seeded providers).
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
  provider_id?: string;
  version?: string;
  manifest?: unknown;
}

interface ProviderRow {
  provider_id?: string;
  id?: string;
  state?: string;
}

// Per-request timeout so a wedged Bazarr+ (accepts the socket but never answers)
// cannot hang an unattended install/update. Bun's fetch has no default timeout.
const REQ_TIMEOUT_MS = 15_000;
// POST /installations queues a job (202) on Bazarr+ 2.8+, or blocks while
// building the venv on older builds. Keep a generous timeout for both.
const INSTALL_TIMEOUT_MS = 180_000;

export async function configureBazarrProviderHub(opts: ProviderHubOptions): Promise<void> {
  const base = opts.base ?? "http://localhost:6767";
  const log = opts.log ?? (() => {});
  const headers: Record<string, string> = {
    "X-API-KEY": opts.apiKey,
    "Content-Type": "application/json",
  };
  const timeoutMs = opts.pollTimeoutMs ?? 120_000;
  const intervalMs = opts.pollIntervalMs ?? 3000;
  const targets = providerHubTargets(opts.flaresolverrUrl);

  // Readiness gate: after `up` (especially on update) Bazarr+ answers /ping and
  // /health with 200 while its DB migrations still 500 the real API for 30-60s.
  // Poll the authenticated /api/system/status until it is truly live before
  // touching the Provider Hub, otherwise every install below silently no-ops.
  await waitForBazarrApiReady(base, opts.apiKey, opts.readyTimeoutMs, opts.readyIntervalMs);

  // fetchWithRetry forgives a transient 500/401 (plain fetch resolves on 500 and
  // would not be retried); still check .ok before parsing the body.
  const catRes = await fetchWithRetry(`${base}/api/provider-hub/catalog`, {
    headers,
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
  });
  if (!catRes.ok) throw new Error(`catalog returned ${catRes.status}`);
  const catalog = (await catRes.json()) as { entries?: CatalogEntry[] };
  const catalogById = new Map<string, CatalogEntry>();
  for (const e of catalog.entries ?? []) {
    if (e.provider_id) catalogById.set(e.provider_id, e);
  }

  // Lazily establish a confirmed form session only when at least one provider
  // actually needs POST /api/provider-hub/installations. On a fresh Bazarr+
  // 2.8+ install, enabled_providers are already seeded and active at startup.
  let confirmedCookie: string | null = null;
  let confirmAttempted = false;

  const ensureConfirmedHeaders = async (): Promise<Record<string, string>> => {
    if (!confirmAttempted && opts.username && opts.password) {
      confirmAttempted = true;
      confirmedCookie = await establishConfirmedSession(
        base,
        opts.apiKey,
        opts.username,
        opts.password,
      );
    }
    return confirmedCookie ? { ...headers, Cookie: confirmedCookie } : headers;
  };

  for (const target of targets) {
    try {
      if (!(await activeInstalledIds(base, headers)).has(target.id)) {
        const entry = catalogById.get(target.id);
        const installBody = buildInstallPayload(entry);
        if (!installBody) {
          log(`Provider Hub: ${target.id} is not in the catalog; skipping`);
          continue;
        }
        const installHeaders = await ensureConfirmedHeaders();
        const res = await fetch(`${base}/api/provider-hub/installations`, {
          method: "POST",
          headers: installHeaders,
          body: JSON.stringify(installBody),
          signal: AbortSignal.timeout(INSTALL_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`install returned ${res.status}`);
        await waitForInstalled(base, headers, target.id, timeoutMs, intervalMs);
      }
      const patch = await fetch(`${base}/api/provider-hub/providers/${target.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ enabled: true, ...(target.config ? { config: target.config } : {}) }),
        signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
      });
      if (!patch.ok) throw new Error(`enable returned ${patch.status}`);
      log(`Provider Hub: ${target.id} installed + enabled`);
    } catch (err) {
      log(
        `Provider Hub: could not set up ${target.id} (${(err as Error).message}); ` +
          `install it later from Bazarr+ Settings, Providers`,
      );
    }
  }
}

function buildInstallPayload(entry: CatalogEntry | undefined): Record<string, unknown> | null {
  if (!entry) return null;
  // Bazarr+ 2.8+ canonical install contract names an entry by source,
  // provider_id, and version; fall back to raw manifest for older builds.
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

// Bazarr+ 2.8+ gates POST /api/provider-hub/installations behind
// @require_password_confirmation when form/basic auth is enabled: the caller
// must establish a form session (POST /api/system/account) and confirm the
// password (POST /api/system/account/confirm) so the session cookie carries a
// live confirmation timestamp.
async function establishConfirmedSession(
  base: string,
  apiKey: string,
  username: string,
  password: string,
): Promise<string | null> {
  const jar = new Map<string, string>();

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

  return formatCookieHeader(jar);
}

async function activeInstalledIds(
  base: string,
  headers: Record<string, string>,
): Promise<Set<string>> {
  const r = await fetch(`${base}/api/provider-hub/providers`, {
    headers,
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`list providers returned ${r.status}`);
  const j = (await r.json()) as { data?: ProviderRow[] };
  return new Set(
    (j.data ?? [])
      .filter((p) => p.state === undefined || p.state === "active")
      .map((p) => p.provider_id ?? p.id)
      .filter((x): x is string => !!x),
  );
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
      if ((await activeInstalledIds(base, headers)).has(id)) return;
    } catch {
      // Transient error while the hub downloads the bundle / builds the venv
      // (it can 5xx mid-build). Keep polling rather than dropping this provider
      // on a single blip; the outer timeout still bounds the wait.
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`install did not finish within ${Math.round(timeoutMs / 1000)}s`);
}
