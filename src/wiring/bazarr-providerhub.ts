import { fetchWithRetry } from "../lib/retry.js";
import type { PendingHubJob } from "../state/schema.js";
import { waitForBazarrApiReady } from "./bazarr.js";

// Bazarr+ 2.8+ loads subtitle providers from the Subtitle Hub (seeded from the
// image's signed catalog floor on first boot for providers in enabled_providers,
// or installed on demand through the REST API).
//
// Lifecycle guarantees:
// 1. Respect user decisions: rows in state "removed" are never reinstalled,
//    "staged" pending-restart rows are treated as installed, and already-active
//    providers are never force-enabled or reconfigured on update/reconfigure.
// 2. Host-wide FlareSolverr: arrstack injects FLARESOLVERR_URL on Bazarr+, so we
//    do NOT stamp per-provider flaresolverr_url onto opensubtitles (which would
//    override the host-wide setting and overwrite user edits).
// 3. Deterministic catalog selection: exclude blocked/incompatible entries and
//    strictly rank source === "official" above trusted third-party catalogs.
// 4. Complete password confirmation: handle form, basic, and disabled auth via
//    server-reported 403 { code: "confirm_password", auth_type }, renew once on
//    expired 600s confirmation window, and stop immediately on wrong-password
//    403 or 429 rate limits.
// 5. Accurate job tracking: read job_id from 202 responses and poll
//    GET /api/system/jobs so retrying a previously failed provider never aborts
//    on its stale failed row, while genuinely failed jobs fail fast.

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
  // "update" preserves user-disabled and user-removed providers (including
  // previously provisioned providers whose installation row Bazarr+ deleted
  // after removal completed).
  mode?: "install" | "update";
  // Default provider IDs previously provisioned for this install. When omitted
  // (undefined) in mode "update", conservatively assumes the 5 historical
  // defaults were previously attempted (for upgrades from older installs) so
  // user-removed providers are not reinstalled. Pass [] for a brand-new Bazarr.
  previouslyProvisioned?: string[];
  // Accepted HTTP 202 install jobs whose polling timed out on an earlier run,
  // keyed by Bazarr+ (session, job_id) so restarted job IDs are never confused
  // with unrelated jobs in a new backend session.
  pendingJobs?: Record<string, PendingHubJob>;
  // Incremental persistence callback invoked when an async 202 job is accepted,
  // learns its backend session, or resolves.
  onProgress?: (progress: ProviderHubResult) => void;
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

export interface ProviderHubResult {
  provisioned: string[];
  pendingJobs: Record<string, PendingHubJob>;
}

class ProviderInstallFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderInstallFailedError";
  }
}

interface CatalogEntry {
  source?: string;
  source_name?: string;
  provider_id?: string;
  name?: string;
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

type SystemJobStatus = "pending" | "running" | "failed" | "completed" | "cancelled";

const VALID_JOB_STATUSES: ReadonlySet<string> = new Set<SystemJobStatus>([
  "pending",
  "running",
  "failed",
  "completed",
  "cancelled",
]);

interface SystemJobRow {
  job_id: number;
  session: string;
  job_name?: string;
  status: SystemJobStatus;
  error?: { reason?: string; message?: string } | string | null;
}

type JobLookupResult =
  | { status: "found"; job: SystemJobRow }
  | { status: "absent" }
  | { status: "unavailable"; reason: string };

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

// Unattended default provisioning strictly requires canonical catalog metadata
// asserting official source identity and explicit trust (source === "official"
// and trusted === true). Untrusted community entries and manifest self-claims
// are never auto-installed with stored admin credentials.
function isTrustedOfficialEntry(entry: CatalogEntry): boolean {
  return entry.source === "official" && entry.trusted === true;
}

function isEligibleEntry(entry: CatalogEntry): boolean {
  if (entry.blocked === true) return false;
  if (entry.blocked_reason) return false;
  if (entry.compatible === false) return false;
  if (entry.installable === false) return false;
  if (entry.install_refusal) return false;
  return isTrustedOfficialEntry(entry);
}

// Deterministically select the best eligible, explicitly trusted official
// catalog entry per provider_id:
// 1. Exclude blocked, incompatible, non-official, or untrusted entries.
// 2. Break ties by highest version, never by array ordering.
export function selectCatalogEntries(entries: CatalogEntry[]): Map<string, CatalogEntry> {
  const best = new Map<string, CatalogEntry>();
  for (const entry of entries) {
    if (!entry.provider_id || !isEligibleEntry(entry)) continue;
    const existing = best.get(entry.provider_id);
    if (!existing) {
      best.set(entry.provider_id, entry);
      continue;
    }
    const verCmp = compareSemver(entry.version, existing.version);
    if (verCmp > 0) {
      best.set(entry.provider_id, entry);
    }
  }
  return best;
}

export async function configureBazarrProviderHub(
  opts: ProviderHubOptions,
): Promise<ProviderHubResult> {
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
  if (catRes.status !== 200) throw new Error(`catalog returned ${catRes.status}`);
  const catalog = (await catRes.json()) as unknown;
  if (!catalog || typeof catalog !== "object" || !Array.isArray((catalog as { entries?: unknown }).entries)) {
    throw new Error("catalog returned malformed payload (expected { entries: [...] })");
  }
  const catalogById = selectCatalogEntries((catalog as { entries: CatalogEntry[] }).entries);

  // Fail closed before any mutation if the installed-provider inventory read
  // returns a malformed envelope or invalid entries.
  await listProviderRows(base, headers);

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

  // Existing installs upgraded from versions before bazarr_providers_provisioned
  // already had all five defaults attempted on install/update. In update mode
  // with undefined history, conservatively seed the baseline with the default
  // set so absent providers (e.g. removed before upgrading) are not silently
  // reinstalled; keep fresh install mode separate.
  const previouslyProvisioned = new Set<string>(
    opts.previouslyProvisioned !== undefined
      ? opts.previouslyProvisioned
      : mode === "update"
        ? targets.map((t) => t.id)
        : [],
  );
  const provisioned = new Set<string>(previouslyProvisioned);
  const pendingJobs: Record<string, PendingHubJob> = {};
  for (const [k, v] of Object.entries(opts.pendingJobs ?? {})) {
    pendingJobs[k] = { ...v };
  }
  const notifyProgress = (): void => {
    const clonedJobs: Record<string, PendingHubJob> = {};
    for (const [k, v] of Object.entries(pendingJobs)) {
      clonedJobs[k] = { ...v };
    }
    try {
      opts.onProgress?.({
        provisioned: [...provisioned],
        pendingJobs: clonedJobs,
      });
    } catch {
      // Persistence errors are reported by the caller's callback.
    }
  };

  for (const target of targets) {
    try {
      const rows = await listProviderRows(base, headers);
      const existing = rows.get(target.id);

      // Reconcile any previously accepted async 202 job BEFORE retrying either
      // an absent provider or a stale failed row. Keyed on (session, job_id)
      // because Bazarr+ resets job_id counters to 1 on every backend restart.
      if (
        Object.prototype.hasOwnProperty.call(pendingJobs, target.id) &&
        (!existing || existing.state === "failed")
      ) {
        const prior = pendingJobs[target.id];
        if (prior.job_id !== null && prior.session) {
          const lookup = await fetchSystemJob(base, headers, prior.job_id);
          if (lookup.status === "unavailable") {
            // Transient lookup error (HTTP 5xx, network, malformed): preserve
            // the pending entry and skip this run rather than losing retries.
            log(
              `Provider Hub: ${target.id} job ${prior.job_id} lookup unavailable (${lookup.reason}); preserving pending state`,
            );
            continue;
          }
          if (lookup.status === "found") {
            const sessionMatches =
              typeof lookup.job.session === "string" && lookup.job.session === prior.session;
            if (sessionMatches) {
              if (lookup.job.status === "pending" || lookup.job.status === "running") {
                log(
                  `Provider Hub: ${target.id} install job ${prior.job_id} is still ${lookup.job.status}; skipping`,
                );
                continue;
              }
              if (lookup.job.status === "failed" || lookup.job.status === "cancelled") {
                delete pendingJobs[target.id];
                notifyProgress();
              } else if (lookup.job.status === "completed") {
                // Job explicitly completed in the same session.
                delete pendingJobs[target.id];
                if (!existing) {
                  provisioned.add(target.id);
                  notifyProgress();
                  log(
                    `Provider Hub: ${target.id} accepted job ${prior.job_id} completed and provider is absent; not reinstalling`,
                  );
                  continue;
                }
                notifyProgress();
              } else {
                // Defensive fallback: preserve pending state on any unrecognized status.
                log(
                  `Provider Hub: ${target.id} job ${prior.job_id} returned unexpected status; preserving pending state`,
                );
                continue;
              }
            } else {
              // Session mismatch: Bazarr+ restarted and reused job_id for an
              // unrelated job. Never act on the unrelated job's status.
              delete pendingJobs[target.id];
              if (!existing) {
                provisioned.add(target.id);
                notifyProgress();
                log(
                  `Provider Hub: ${target.id} prior job ${prior.job_id} belonged to an older Bazarr+ session and provider is absent; not reinstalling`,
                );
                continue;
              }
              notifyProgress();
            }
          } else {
            // lookup.status === "absent" (HTTP 200 confirmed job evicted/gone).
            delete pendingJobs[target.id];
            if (!existing) {
              provisioned.add(target.id);
              notifyProgress();
              log(
                `Provider Hub: ${target.id} prior job ${prior.job_id} is no longer in queue and provider is absent; not reinstalling`,
              );
              continue;
            }
            notifyProgress();
          }
        } else if (prior.job_id !== null && prior.awaiting_session) {
          // Newly accepted 202 job whose initial polls never returned a valid
          // session (e.g. transient 5xx or malformed job responses): probe once.
          const lookup = await fetchSystemJob(base, headers, prior.job_id);
          if (lookup.status === "unavailable") {
            log(
              `Provider Hub: ${target.id} job ${prior.job_id} lookup unavailable (${lookup.reason}); preserving pending state`,
            );
            continue;
          }
          if (
            lookup.status === "found" &&
            (lookup.job.status === "pending" || lookup.job.status === "running") &&
            matchesProviderInstallJobName(
              lookup.job.job_name,
              target.id,
              catalogById.get(target.id)?.name,
            )
          ) {
            // Corroborated nonterminal install job for this provider: persist the
            // observed session so later lookups require session continuity.
            pendingJobs[target.id] = { job_id: prior.job_id, session: lookup.job.session };
            notifyProgress();
            log(
              `Provider Hub: ${target.id} job ${prior.job_id} is still ${lookup.job.status} (captured session); preserving pending state`,
            );
            continue;
          }
          // Job already terminated or left the queue without a prior captured
          // session: cannot prove session continuity across restarts, so take
          // the conservative non-reinstall branch (never reinstall removed providers).
          delete pendingJobs[target.id];
          if (!existing) {
            provisioned.add(target.id);
            notifyProgress();
            log(
              `Provider Hub: ${target.id} prior job ${prior.job_id} had no prior session and provider is absent; not reinstalling`,
            );
            continue;
          }
          notifyProgress();
        } else {
          // Legacy numeric or unkeyed pending job (no session to match against).
          delete pendingJobs[target.id];
          if (!existing) {
            provisioned.add(target.id);
            notifyProgress();
            log(
              `Provider Hub: ${target.id} had an unkeyed prior install and is absent; not reinstalling`,
            );
            continue;
          }
          notifyProgress();
        }
      }

      // Respect explicit user removal: never reinstall a provider the user
      // deliberately removed, whether Bazarr+ still holds a transient "removed"
      // row or has already deleted the row after removal completed.
      if (existing && existing.state === "removed") {
        delete pendingJobs[target.id];
        provisioned.add(target.id);
        notifyProgress();
        log(`Provider Hub: ${target.id} was removed by user; preserving choice`);
        continue;
      }
      if (!existing && mode === "update" && previouslyProvisioned.has(target.id)) {
        log(
          `Provider Hub: ${target.id} was previously provisioned and is now absent; not reinstalling (install from Subtitle Hub if wanted)`,
        );
        continue;
      }

      // In update mode, only retry a failed provider when it is explicitly
      // enabled (enabled === true). If disabled or missing enabled state,
      // skip unattended retry so Bazarr+ cannot auto-enable it on reinstall.
      if (mode === "update" && existing?.state === "failed" && existing.enabled !== true) {
        delete pendingJobs[target.id];
        provisioned.add(target.id);
        notifyProgress();
        log(
          `Provider Hub: ${target.id} is failed and not explicitly enabled; skipping unattended retry`,
        );
        continue;
      }

      // Treat "active", "staged" (pending-restart update), or legacy undefined
      // state as already installed.
      const alreadyInstalled =
        existing !== undefined &&
        (existing.state === undefined ||
          existing.state === "active" ||
          existing.state === "staged");

      if (alreadyInstalled) {
        delete pendingJobs[target.id];
        provisioned.add(target.id);
        notifyProgress();
        // In update/reconfigure mode, never re-enable user-disabled providers
        // or touch config. In fresh install mode, only enable if explicitly
        // disabled (fresh 2.8+ boots already seed enabled_providers as enabled).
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

      // Not yet installed (or previously failed): install strictly from an
      // explicitly trusted official catalog entry.
      const entry = catalogById.get(target.id);
      const installBody = buildInstallPayload(entry);
      if (!installBody) {
        log(`Provider Hub: ${target.id} has no eligible official catalog entry; skipping`);
        continue;
      }

      const wasPreviouslyFailed = existing?.state === "failed";
      const res = await postInstallWithConfirm(installBody);
      if (!res.ok) throw new Error(`install returned ${res.status}`);
      const jobId = await extractJobId(res);
      // Persist accepted job BEFORE polling so a timeout or crash never loses
      // evidence that Bazarr+ accepted this installation asynchronously.
      pendingJobs[target.id] =
        jobId !== undefined ? { job_id: jobId, awaiting_session: true } : { job_id: null };
      notifyProgress();
      try {
        await waitForInstalled(
          base,
          headers,
          target.id,
          timeoutMs,
          intervalMs,
          jobId,
          wasPreviouslyFailed,
          (session) => {
            if (pendingJobs[target.id] && pendingJobs[target.id].session !== session) {
              pendingJobs[target.id] = { job_id: pendingJobs[target.id].job_id, session };
              notifyProgress();
            }
          },
          entry?.name,
        );
      } catch (waitErr) {
        if (waitErr instanceof ProviderInstallFailedError) {
          delete pendingJobs[target.id];
          notifyProgress();
        }
        throw waitErr;
      }
      delete pendingJobs[target.id];
      provisioned.add(target.id);
      notifyProgress();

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

  return { provisioned: [...provisioned], pendingJobs };
}

/**
 * Verify that a Bazarr+ `/api/system/jobs` `job_name` matches a Provider Hub
 * installation job for `providerId` (`bazarr/provider_hub/jobs.py:205`:
 * `f"Installing {_noun(...)} {name or provider_id}"`), preventing initial or
 * recovered job polling from adopting an unrelated job after a backend restart.
 */
function matchesProviderInstallJobName(
  jobName: string | undefined,
  providerId: string,
  displayName?: string,
): boolean {
  if (typeof jobName !== "string") return false;
  const m = jobName.trim().match(/^Installing\s+(?:provider|plugin)\s+(.+)$/i);
  if (!m) return false;
  const labelTarget = m[1].trim().toLowerCase();
  if (labelTarget === providerId.toLowerCase()) return true;
  if (typeof displayName === "string" && displayName.trim()) {
    return labelTarget === displayName.trim().toLowerCase();
  }
  return false;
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

async function extractJobId(res: Response): Promise<number | undefined> {
  try {
    const body = (await res.json()) as { job_id?: unknown };
    return typeof body?.job_id === "number" &&
      Number.isSafeInteger(body.job_id) &&
      body.job_id > 0
      ? body.job_id
      : undefined;
  } catch {
    return undefined;
  }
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

// Exact installation row states written by Bazarr+ Provider Hub.
const VALID_PROVIDER_STATES = new Set(["active", "staged", "failed", "removed"]);

async function listProviderRows(
  base: string,
  headers: Record<string, string>,
): Promise<Map<string, ProviderRow>> {
  const r = await fetch(`${base}/api/provider-hub/providers`, {
    headers,
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
  });
  if (r.status !== 200) throw new Error(`list providers returned ${r.status}`);
  const j = (await r.json()) as unknown;
  if (!j || typeof j !== "object" || !Array.isArray((j as { data?: unknown }).data)) {
    throw new Error("list providers returned malformed payload (expected { data: [...] })");
  }
  const map = new Map<string, ProviderRow>();
  for (const raw of (j as { data: unknown[] }).data) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("list providers returned malformed provider entry");
    }
    const row = raw as ProviderRow;
    const id =
      typeof row.provider_id === "string" && row.provider_id.trim()
        ? row.provider_id.trim()
        : typeof row.id === "string" && row.id.trim()
          ? row.id.trim()
          : "";
    if (!id) {
      throw new Error("list providers returned entry without provider_id");
    }
    if (map.has(id)) {
      throw new Error(`list providers returned duplicate provider_id '${id}'`);
    }
    if (
      row.state !== undefined &&
      (typeof row.state !== "string" || !VALID_PROVIDER_STATES.has(row.state))
    ) {
      throw new Error(`list providers returned invalid state for '${id}'`);
    }
    if (row.enabled !== undefined && typeof row.enabled !== "boolean") {
      throw new Error(`list providers returned non-boolean enabled flag for '${id}'`);
    }
    map.set(id, row);
  }
  return map;
}

async function fetchSystemJob(
  base: string,
  headers: Record<string, string>,
  jobId: number,
): Promise<JobLookupResult> {
  try {
    const r = await fetch(
      `${base}/api/system/jobs?id=${encodeURIComponent(String(jobId))}`,
      {
        headers,
        signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
      },
    );
    if (r.status !== 200) {
      return { status: "unavailable", reason: `HTTP ${r.status}` };
    }
    const j = (await r.json()) as { data?: unknown };
    if (!j || typeof j !== "object" || !Array.isArray(j.data)) {
      return { status: "unavailable", reason: "malformed payload" };
    }
    // Bazarr+ filters /api/system/jobs?id=<jobId> strictly to the requested ID
    // (bazarr/app/jobs_queue.py), so data must be empty (confirmed absent) or a
    // single validated row matching jobId. Any extra or non-matching entry is
    // contradictory and treated as unavailable so pending retries are preserved.
    if (j.data.length === 0) {
      return { status: "absent" };
    }
    if (j.data.length > 1) {
      return { status: "unavailable", reason: "unexpected multiple job entries" };
    }
    const raw = j.data[0];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { status: "unavailable", reason: "malformed job entry" };
    }
    const row = raw as Record<string, unknown>;
    if (typeof row.job_id !== "number" || !Number.isInteger(row.job_id)) {
      return { status: "unavailable", reason: "malformed job_id" };
    }
    if (row.job_id !== jobId) {
      return { status: "unavailable", reason: `unexpected job_id ${row.job_id}` };
    }
    if (typeof row.session !== "string" || !row.session.trim()) {
      return { status: "unavailable", reason: "missing job session" };
    }
    if (typeof row.status !== "string" || !VALID_JOB_STATUSES.has(row.status)) {
      return { status: "unavailable", reason: "invalid job status" };
    }
    return {
      status: "found",
      job: {
        job_id: jobId,
        session: row.session.trim(),
        job_name: typeof row.job_name === "string" ? row.job_name : undefined,
        status: row.status as SystemJobStatus,
        error: row.error as SystemJobRow["error"],
      },
    };
  } catch (err) {
    return { status: "unavailable", reason: (err as Error).message ?? "network error" };
  }
}

function formatJobError(job: SystemJobRow): string {
  if (typeof job.error === "string" && job.error.trim()) return job.error.trim();
  if (job.error && typeof job.error === "object") {
    const msg = job.error.message || job.error.reason;
    if (msg) return msg;
  }
  return `install job ${job.status ?? "failed"}`;
}

async function waitForInstalled(
  base: string,
  headers: Record<string, string>,
  id: string,
  timeoutMs: number,
  intervalMs: number,
  jobId?: number,
  wasPreviouslyFailed = false,
  onJobSession?: (session: string) => void,
  displayName?: string,
): Promise<void> {
  const start = Date.now();
  let capturedSession: string | undefined;
  while (Date.now() - start < timeoutMs) {
    try {
      // Prefer tracking the queued job via /api/system/jobs when job_id was
      // returned: avoids mistaking a pre-existing stale "failed" row for a
      // failure of the retry job, and surfaces early job failures fast even
      // before any provider row is created.
      if (jobId !== undefined) {
        const lookup = await fetchSystemJob(base, headers, jobId);
        if (lookup.status === "found") {
          const job = lookup.job;
          const jobSession =
            typeof job.session === "string" && job.session.trim() ? job.session.trim() : undefined;
          const isForeignBeforeCapture =
            !capturedSession && !matchesProviderInstallJobName(job.job_name, id, displayName);
          const isForeignAfterCapture =
            Boolean(capturedSession && jobSession && jobSession !== capturedSession);
          if (isForeignBeforeCapture || isForeignAfterCapture) {
            // Bazarr+ restarted before/during polling and reused jobId for an
            // unrelated job; ignore this foreign job row (never adopt its
            // session or act on its failure) and check provider state directly.
          } else {
            if (!capturedSession && jobSession) {
              capturedSession = jobSession;
              onJobSession?.(capturedSession);
            }
            if (job.status === "failed" || job.status === "cancelled") {
              throw new ProviderInstallFailedError(`install failed: ${formatJobError(job)}`);
            }
            if (job.status === "completed") {
              const row = (await listProviderRows(base, headers)).get(id);
              if (
                row &&
                (row.state === undefined || row.state === "active" || row.state === "staged")
              ) {
                return;
              }
            }
            // Job is still queued or running; wait for the next poll without
            // aborting on any stale pre-existing row state.
            await new Promise((r) => setTimeout(r, intervalMs));
            continue;
          }
        }
      }

      const row = (await listProviderRows(base, headers)).get(id);
      if (row) {
        if (row.state === undefined || row.state === "active" || row.state === "staged") {
          return;
        }
        if (row.state === "failed" && !wasPreviouslyFailed) {
          throw new ProviderInstallFailedError(
            row.last_error ? `install failed: ${row.last_error}` : "install failed: provider entered failed state",
          );
        }
      }
    } catch (err) {
      if (err instanceof ProviderInstallFailedError) throw err;
      // Transient error while the hub downloads the bundle / builds the venv.
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`install did not finish within ${Math.round(timeoutMs / 1000)}s`);
}
