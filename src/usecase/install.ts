import {
  readFileSync,
  mkdirSync,
  existsSync,
  lstatSync,
} from "node:fs";
import { join } from "node:path";
import {
  assertSafeSubpathNoSymlinks,
  atomicWriteFileExclusive,
  chownDirNoFollow,
  ensureDirNoFollow,
  readRegularFileNoFollow,
  UnsafePathError,
} from "../lib/fs.js";

import { ADMIN_USERNAME_RE, type PendingHubJob, type State } from "../state/schema.js";
import { reconcileServices } from "../state/reconcile.js";
import type { Logger } from "../lib/log.js";
import { createLogger } from "../lib/log.js";
import { exec } from "../lib/exec.js";
import { shellQuote } from "../lib/shell.js";
import { createStorageLayout } from "../storage/layout.js";
import { generateApiKey } from "../lib/random.js";
import { bcryptHash, qbitPbkdf2Hash, bazarrPbkdf2Hash } from "../auth/hash.js";
import { renderEnvFile } from "../renderer/env.js";
import { renderCompose } from "../renderer/compose.js";
import { getTemplateSource } from "../renderer/engine.js";
import { renderCaddyfile } from "../renderer/caddy.js";
import { renderServarrConfig } from "../renderer/servarr-config.js";
import {
  BAZARR_MAX_SESSION_GENERATION_DIGITS,
  renderBazarrConfig,
  mergeBazarrConfig,
  bazarrConfigMatchesPasswordHash,
  findConflictingBazarrSections,
  isDynaconfConverterDirective,
  isEmptyBazarrYaml,
  isEncryptedBazarrSecret,
  isHttpHeaderSafeBazarrApiKey,
  isValidBazarrFlaskSecret,
  readExistingBazarrApiKey,
  readExistingBazarrAuthType,
  readExistingBazarrFlaskSecret,
  readExistingBazarrSessionGeneration,
  hasEncryptedBazarrApiKey,
  validateBazarrAuthConfig,
  validateBazarrYamlForDynaconf,
  validateExistingBazarrApiKeyForHttp,
  type BazarrConfigOptions,
  type MergeBazarrConfigOptions,
} from "../renderer/bazarr-config.js";
import {
  accumulateBazarrSessionGenFromYaml,
  bazarrConfigMeetsExpectedSessionGen,
  parseOptionalSessionGenBigInt,
  parseSessionGenBigInt,
  serializeSessionGen,
} from "./bazarr-session-gen.js";
import { renderQbitConfig } from "../renderer/qbit-config.js";
import { renderRecyclarrConfig } from "../renderer/recyclarr-config.js";
import { renderJellyfinEncoding } from "../renderer/jellyfin-encoding.js";
import { renderFirstRun } from "../renderer/first-run.js";
import { renderDnsmasqConf } from "../renderer/dnsmasq.js";
import { getServicesByIds } from "../catalog/index.js";
import { readStateOrExplain, writeAdminCredentials, writeState } from "../state/store.js";
import { addProwlarrIndexers } from "../wiring/prowlarr-indexers.js";
import { registerProwlarrApps } from "../wiring/prowlarr-apps.js";
import {
  configureProwlarrFlaresolverr,
  tagExistingProwlarrIndexers,
  repushProwlarrIndexersToApps,
} from "../wiring/prowlarr-flaresolverr.js";
import { linkJellyseerrToArrs } from "../wiring/jellyseerr-arr.js";
import { seedArrAdmin, ARR_AUTH_TARGETS } from "../wiring/arr-auth.js";
import { configureTrailarr } from "../wiring/trailarr.js";
import { configureArr } from "../wiring/sonarr-radarr.js";
import { configureQbit } from "../wiring/qbittorrent.js";
import { isNordVpnToken, resolveVpnWireguardKey } from "../wiring/nordvpn.js";
import { setupJellyfin } from "../wiring/jellyfin.js";
import { linkJellyseerr } from "../wiring/jellyseerr.js";
import {
  BazarrSettingsReadValidationError,
  configureBazarrLanguages,
  confirmLegacyTranslatorStopped,
  findLegacyTranslatorNotice,
} from "../wiring/bazarr.js";
import {
  canClearLegacyConfirmOnNone,
  captureOwnedLegacyTranslatorContainers,
  getBazarrContainerStartedAtMs,
  isValidIsoTimestamp,
  verifyLegacyTranslatorContainersRemoved,
} from "../wiring/bazarr-legacy.js";
import { cleanupBazarrManagedOci, type ExecFn } from "../wiring/bazarr-oci.js";
import { configureBazarrProviderHub } from "../wiring/bazarr-providerhub.js";
import { runRecyclarrSync } from "../wiring/recyclarr.js";
import {
  assertNoForeignProjectContainers,
  findMediaPurgeConflict,
  validateAbsoluteMediaPaths,
  validateInstallDirPath,
} from "./cleanup.js";

export type StepStatus = "pending" | "running" | "done" | "failed";
export interface StepUpdate {
  step: string;
  status: StepStatus;
  message?: string;
  durationMs?: number;
}

export interface InstallResult {
  // `url` is the canonical URL for the chosen access mode (public HTTPS in
  // duckdns/cloudflare, hostname HTTP in local-DNS, direct host:port otherwise).
  // `localUrl` is the LAN fallback a user can always reach from the same subnet
  // even without hairpin-NAT or local DNS — present only when `url` is NOT
  // already that direct host:port URL.
  urls: Array<{ name: string; url: string; localUrl?: string; description: string }>;
  password: string;
  adminUser: string;
  installDir: string;
  // Populated only when remote_access.mode is duckdns or cloudflare. Drives
  // the "open 80/443 on router + firewall" block on the done screen so users
  // don't wonder why https://{svc}.{domain} loads locally but not from a
  // phone on cellular.
  publicAccess?: {
    mode: "duckdns" | "cloudflare";
    domain: string;
    hostIp: string;
  };
}

async function runStep(
  name: string,
  onStep: (u: StepUpdate) => void,
  log: Logger,
  fn: () => Promise<void>
): Promise<void> {
  onStep({ step: name, status: "running" });
  const start = Date.now();
  try {
    await fn();
    const ms = Date.now() - start;
    log.info(name, `completed in ${ms}ms`);
    onStep({ step: name, status: "done", durationMs: ms });
  } catch (err: any) {
    log.error(name, err.message ?? String(err));
    onStep({ step: name, status: "failed", message: err.message ?? String(err) });
    throw err;
  }
}

export async function waitForHealth(
  service: string,
  port: number,
  path: string,
  timeoutMs: number,
  installDir: string
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`http://localhost:${port}${path}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  const logs = await exec([
    "docker", "compose", "-f", `${installDir}/docker-compose.yml`,
    "logs", "--tail=200", service,
  ]);
  const tail = logs.ok ? logs.stdout : "unavailable";
  throw new Error(
    `${service} did not become healthy within ${timeoutMs / 1000}s.\n` +
    `Last logs (last 200 lines):\n${tail}\n` +
    `Full logs: docker compose -f ${shellQuote(join(installDir, "docker-compose.yml"))} logs ${service}\n` +
    `Install log: ${shellQuote(join(installDir, "install.log"))}`
  );
}

export async function getHostIp(): Promise<string> {
  const r = await exec(["hostname", "-I"]);
  return r.ok ? r.stdout.trim().split(" ")[0] : "localhost";
}

// DuckDNS subdomains (what the wizard collects) must be turned into the FQDN
// (e.g. "lavx" -> "lavx.duckdns.org") before any renderer consumes them —
// otherwise Caddy tries to issue *.lavx (not a real TLD, ACME fails) and the
// URLs on the done screen dead-end. buildStateFromWizard already does this on
// submit; this is the belt-and-suspenders for callers that build or load
// State through any other path.
function normalizeState(rawState: State): {
  state: State;
  removedRetired: string[];
  removedSidecars: string[];
} {
  let state = rawState;
  if (
    state.remote_access.mode === "duckdns" &&
    state.remote_access.domain &&
    !state.remote_access.domain.endsWith(".duckdns.org")
  ) {
    state = {
      ...state,
      remote_access: {
        ...state.remote_access,
        domain: `${state.remote_access.domain}.duckdns.org`,
      },
    };
  }
  const reconciled = reconcileServices(state);
  return {
    state: reconciled.state,
    removedRetired: reconciled.removedRetired,
    removedSidecars: reconciled.removedSidecars,
  };
}

export interface WriteBazarrConfigResult {
  outcome: "created" | "merged";
  authType: "form" | "basic" | null | undefined;
  sessionGeneration: bigint | undefined;
}

// Atomically write or merge Bazarr+'s config.yaml with mode 0600 and PUID/PGID
// ownership, returning both the outcome and the validated auth.type and
// auth.session_generation emitted into the written content (independent of any
// subsequent concurrent disk modification).
export function writeBazarrConfigFileDetailed(
  configPath: string,
  opts: BazarrConfigOptions,
  puid: number,
  pgid: number,
  mergeOpts: MergeBazarrConfigOptions = {},
  rootDir?: string,
): WriteBazarrConfigResult {
  let content: string;
  let outcome: "created" | "merged";
  const existing = rootDir
    ? readRegularFileNoFollow(rootDir, configPath)
    : existsSync(configPath)
      ? readFileSync(configPath, "utf-8")
      : null;
  // Bazarr+ initializes a zero-byte config.yaml as a fresh install
  // (bazarr/app/config.py:2043-2050, 2122-2124); the installer intentionally
  // also treats whitespace/comment-only YAML documents as empty. Continue
  // rejecting malformed nonempty YAML (scalars, explicit null, sequences, or
  // syntax errors).
  if (existing !== null && !isEmptyBazarrYaml(existing)) {
    content = mergeBazarrConfig(existing, opts, mergeOpts);
    outcome = "merged";
  } else {
    content = renderBazarrConfig(opts);
    outcome = "created";
  }
  const authCheck = validateBazarrAuthConfig(content);
  if (!authCheck.ok) {
    throw new Error(`refusing to write invalid Bazarr config.yaml (${authCheck.reason})`);
  }
  const writtenApiKeyCheck = validateExistingBazarrApiKeyForHttp(content);
  if (!writtenApiKeyCheck.ok) {
    throw new Error(
      `refusing to write Bazarr config.yaml: ${writtenApiKeyCheck.reason}`,
    );
  }
  const writtenApiKey = readExistingBazarrApiKey(content);
  const writtenApiKeyEncrypted = hasEncryptedBazarrApiKey(content);
  if (outcome === "created" || mergeOpts.forceApiKey) {
    if (writtenApiKeyEncrypted || !writtenApiKey || writtenApiKey !== opts.bazarrApiKey) {
      throw new Error(
        "refusing to write Bazarr config.yaml: auth.apikey failed YAML round-trip check",
      );
    }
  } else if (!writtenApiKeyEncrypted && !writtenApiKey) {
    throw new Error(
      "refusing to write Bazarr config.yaml: auth.apikey failed YAML round-trip check",
    );
  }
  const writtenAuthType = readExistingBazarrAuthType(content);
  if (mergeOpts.forceAuthType !== undefined && writtenAuthType !== mergeOpts.forceAuthType) {
    throw new Error(
      `refusing to write Bazarr config.yaml: auth.type (${JSON.stringify(writtenAuthType)}) does not match required auth.type (${JSON.stringify(mergeOpts.forceAuthType)})`,
    );
  }
  if (opts.authType !== undefined && writtenAuthType !== opts.authType) {
    throw new Error(
      `refusing to write Bazarr config.yaml: auth.type (${JSON.stringify(writtenAuthType)}) does not match expected auth.type (${JSON.stringify(opts.authType)})`,
    );
  }
  if (
    (outcome === "created" || mergeOpts.syncCredentials) &&
    writtenAuthType !== null
  ) {
    if (isDynaconfConverterDirective(opts.username)) {
      throw new Error(
        "refusing to write Bazarr config.yaml: auth.username starts with a Dynaconf conversion directive that Bazarr+ cannot load literally",
      );
    }
    if (!bazarrConfigMatchesPasswordHash(content, opts.passwordHash, writtenAuthType, opts.username)) {
      throw new Error(
        "refusing to write Bazarr config.yaml: synchronized credentials failed YAML round-trip check",
      );
    }
  }
  const roundTrippedSecret = readExistingBazarrFlaskSecret(content);
  if (
    !isValidBazarrFlaskSecret(roundTrippedSecret) ||
    (outcome === "created" &&
      isValidBazarrFlaskSecret(opts.flaskSecretKey) &&
      roundTrippedSecret !== opts.flaskSecretKey)
  ) {
    throw new Error(
      "refusing to write Bazarr config.yaml: flask_secret_key failed YAML round-trip check",
    );
  }
  const emittedSessionGeneration = readExistingBazarrSessionGeneration(content);
  atomicWriteFileExclusive(configPath, content, {
    mode: 0o600,
    uid: puid,
    gid: pgid,
    rootDir,
  });
  return {
    outcome,
    authType: writtenAuthType,
    sessionGeneration: emittedSessionGeneration,
  };
}

// Atomically write or merge Bazarr+'s config.yaml with mode 0600 and PUID/PGID
// ownership. On reconfigure/resume, merges only installer-owned keys so
// Bazarr+ 2.8+'s general.secrets_encryption_key, explicit auth.type: null,
// provider credentials, and user settings are never clobbered.
export function writeBazarrConfigFile(
  configPath: string,
  opts: BazarrConfigOptions,
  puid: number,
  pgid: number,
  mergeOpts: MergeBazarrConfigOptions = {},
  rootDir?: string,
): "created" | "merged" {
  return writeBazarrConfigFileDetailed(configPath, opts, puid, pgid, mergeOpts, rootDir).outcome;
}

// Recover a secret already written into an installer-owned file (.env,
// Bazarr config.yaml) so an upgrade to a version that persists it in state.json
// doesn't rotate it. Returns the trimmed first capture group, or undefined if
// the file is absent/unreadable or the pattern doesn't match.
export function readSecretFromFile(
  path: string,
  re: RegExp,
  rootDir?: string,
): string | undefined {
  try {
    const raw = rootDir
      ? readRegularFileNoFollow(rootDir, path)
      : readFileSync(path, "utf-8");
    if (raw === null) return undefined;
    const m = raw.match(re);
    return m?.[1]?.trim() || undefined;
  } catch (err) {
    if (err instanceof UnsafePathError) throw err;
    return undefined;
  }
}

export interface InstallDeps {
  execFn: ExecFn;
  waitForHealthFn: typeof waitForHealth;
  getHostIpFn: typeof getHostIp;
  legacyConfirmTimeoutMs: number;
  legacyConfirmIntervalMs: number;
  bazarrPingWaitMs: number;
  now: () => number;
  writeBazarrConfigFn: typeof writeBazarrConfigFileDetailed;
}

async function waitBrieflyForBazarrPing(timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const remaining = Math.max(1, deadline - Date.now());
      const res = await fetch("http://localhost:6767/api/system/ping", {
        signal: AbortSignal.timeout(Math.min(2000, remaining)),
      });
      if (res.ok) return;
    } catch {
      // Still booting.
    }
    const sleepMs = Math.min(500, deadline - Date.now());
    if (sleepMs <= 0) break;
    await new Promise((r) => setTimeout(r, sleepMs));
  }
}

async function probeStoredBazarrApiKey(
  apiKey: string,
): Promise<"valid" | "rejected" | "unreachable"> {
  try {
    const res = await fetch("http://localhost:6767/api/system/status", {
      headers: { "X-API-KEY": apiKey },
      signal: AbortSignal.timeout(2000),
    });
    if (res.status === 200) return "valid";
    if (res.status === 401 || res.status === 403) return "rejected";
    return "unreachable";
  } catch {
    return "unreachable";
  }
}

/**
 * Pre-create and chown `config/caddy/caddy` to PUID/PGID so Caddy's root-written
 * `autosave.json` sits inside a user-owned directory on new installs. When an
 * existing install already has a root-owned mode 0700 `config/caddy/caddy`
 * directory, `ensureDirNoFollow` throws EACCES/EPERM; verify via `lstatSync`
 * that it is a real directory (not a symlink) and continue with a warning.
 * Symlinks and other `UnsafePathError` conditions still abort.
 */
export function prepareCaddyAutosaveDir(
  installDir: string,
  caddyConfigDir: string,
  puid: number,
  pgid: number,
  log?: Pick<Logger, "warn">,
): void {
  const caddyAutosaveDir = join(caddyConfigDir, "caddy");
  let phase: "ensure" | "chown" = "ensure";
  try {
    ensureDirNoFollow(installDir, caddyAutosaveDir);
    phase = "chown";
    chownDirNoFollow(installDir, caddyAutosaveDir, puid, pgid, { strict: true });
  } catch (err: any) {
    if (err?.code !== "EACCES" && err?.code !== "EPERM") {
      throw err;
    }
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(caddyAutosaveDir);
    } catch {
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw err;
    }
    const modeOctal = `0${(st.mode & 0o777).toString(8).padStart(3, "0")}`;
    const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
    let msg: string;
    if (phase === "chown") {
      msg =
        `Could not chown ${caddyAutosaveDir} to ${puid}:${pgid} (owner uid ${st.uid}, mode ${modeOctal}). ` +
        `Optional: sudo chown ${puid}:${pgid} ${shellQuote(caddyAutosaveDir)}`;
    } else if (currentUid !== null && st.uid === currentUid) {
      msg =
        `Leaving existing inaccessible directory ${caddyAutosaveDir} (uid ${st.uid}, mode ${modeOctal}) as is (Caddy still writes autosave.json as root). ` +
        `Optional: chmod 700 ${shellQuote(caddyAutosaveDir)}`;
    } else {
      const ownerLabel = st.uid === 0 ? "root-owned" : `uid-${st.uid}-owned`;
      msg =
        `Leaving existing ${ownerLabel} ${caddyAutosaveDir} (mode ${modeOctal}) as is (Caddy still writes autosave.json as root). ` +
        `Optional: sudo chown ${puid}:${pgid} ${shellQuote(caddyAutosaveDir)}`;
    }
    log?.warn("Pre-write service configs", msg);
  }
}

function assertRepresentableSessionGeneration(
  gen: bigint,
  installDir: string,
  context: string,
  stateField:
    | "bazarr_session_generation"
    | "bazarr_restart_expected_session_generation" = "bazarr_session_generation",
): void {
  if (gen.toString().length > BAZARR_MAX_SESSION_GENERATION_DIGITS) {
    throw new Error(
      `Bazarr+ auth.session_generation (${context}) exceeds Python's ${BAZARR_MAX_SESSION_GENERATION_DIGITS}-digit decimal integer limit. ` +
        `Stop Bazarr+, reset auth.session_generation in ${join(installDir, "config", "bazarr", "config", "config.yaml")} and ${stateField} (and any bazarr_session_generation / bazarr_restart_expected_session_generation entries) in ${join(installDir, "state.json")} to a smaller non-negative integer, then re-run: arrstack install --resume --install-dir ${shellQuote(installDir)}`,
    );
  }
}

interface BazarrSessionGenerationPlan {
  forceAuthTypeOnResume: "form" | "basic" | undefined;
  expectedAuthTypeForWrite: "form" | "basic" | null;
  willEmitNextSessionGen: boolean;
  effectiveSessionGenForWrite: bigint;
}

// Single source of truth for Bazarr+ auth.type and next auth.session_generation
// planning, shared between read-only preflight and Step 7 so both paths always
// agree on representability and monotonic advancement.
function planBazarrSessionGeneration(opts: {
  highWaterGen: bigint;
  existingYaml: string | undefined;
  prevDiskAuthType: "form" | "basic" | null | undefined;
  existingBazarrLikelyRunning: boolean;
  bazarrRestartPending: boolean;
  bazarrRestartExpectedAuthType: "form" | "basic" | null | undefined;
  epochSec: bigint;
}): BazarrSessionGenerationPlan {
  const candidateSessionGen = accumulateBazarrSessionGenFromYaml(
    opts.highWaterGen,
    opts.existingYaml,
  );
  // When merging an existing config.yaml, advance past the durable high-water
  // mark (prevGen + 1). When recreating a missing/empty config.yaml over an
  // existing install/DB (or when prior generation history exists), jump to
  // max(candidateSessionGen + 1, epochSeconds, 1) so repeated recoveries or
  // clock rollbacks can never revive previously revoked cookies.
  const nextSessionGeneration: bigint =
    opts.existingYaml !== undefined
      ? candidateSessionGen + 1n
      : opts.existingBazarrLikelyRunning || candidateSessionGen > 0n
        ? candidateSessionGen + 1n > opts.epochSec
          ? candidateSessionGen + 1n
          : opts.epochSec
        : 0n;
  const forceAuthTypeOnResume =
    opts.bazarrRestartPending &&
    (opts.bazarrRestartExpectedAuthType === "form" ||
      opts.bazarrRestartExpectedAuthType === "basic") &&
    opts.prevDiskAuthType !== opts.bazarrRestartExpectedAuthType
      ? opts.bazarrRestartExpectedAuthType
      : undefined;
  const expectedAuthTypeForWrite: "form" | "basic" | null =
    forceAuthTypeOnResume ??
    (opts.existingYaml !== undefined
      ? opts.prevDiskAuthType !== undefined
        ? opts.prevDiskAuthType
        : "form"
      : opts.bazarrRestartPending && opts.bazarrRestartExpectedAuthType === null
        ? null
        : "form");
  const willEmitNextSessionGen =
    opts.existingYaml === undefined || expectedAuthTypeForWrite !== null;
  const effectiveSessionGenForWrite = willEmitNextSessionGen
    ? nextSessionGeneration
    : candidateSessionGen;
  return {
    forceAuthTypeOnResume,
    expectedAuthTypeForWrite,
    willEmitNextSessionGen,
    effectiveSessionGenForWrite,
  };
}

export async function runInstall(
  rawState: State,
  adminPassword: string,
  onStep: (update: StepUpdate) => void,
  deps?: Partial<InstallDeps>,
): Promise<InstallResult> {
  const d: InstallDeps = {
    execFn: deps?.execFn ?? exec,
    waitForHealthFn: deps?.waitForHealthFn ?? waitForHealth,
    getHostIpFn: deps?.getHostIpFn ?? getHostIp,
    legacyConfirmTimeoutMs: deps?.legacyConfirmTimeoutMs ?? 30_000,
    legacyConfirmIntervalMs: deps?.legacyConfirmIntervalMs ?? 2000,
    bazarrPingWaitMs: deps?.bazarrPingWaitMs ?? 15_000,
    now: deps?.now ?? Date.now,
    writeBazarrConfigFn: deps?.writeBazarrConfigFn ?? writeBazarrConfigFileDetailed,
  };
  const { state } = normalizeState(rawState);
  const installDir = state.install_dir;
  const installDirErr = validateInstallDirPath(installDir);
  if (installDirErr) {
    throw new Error(`Invalid install directory: ${installDirErr}`);
  }
  const mediaPaths = [state.storage_root, ...(state.extra_paths ?? [])];
  const relativeMediaErr = validateAbsoluteMediaPaths(mediaPaths);
  if (relativeMediaErr) {
    throw new Error(`Invalid storage configuration: ${relativeMediaErr}`);
  }
  const mediaConflict = findMediaPurgeConflict(installDir, mediaPaths);
  if (mediaConflict) {
    throw new Error(`Invalid storage configuration: ${mediaConflict}`);
  }
  const logPath = join(installDir, "install.log");
  const rootFilesToPreflight = [
    "install.log",
    "state.json",
    "admin.txt",
    ".env",
    "docker-compose.yml",
    "Caddyfile",
    "FIRST-RUN.md",
  ] as const;

  // When installDir already exists, preflight root files and read existing
  // state.json BEFORE creating install.log or mutating any files. Abort
  // immediately with actionable recovery guidance if an existing state.json is
  // corrupt or unreadable so we never overwrite it.
  let diskState: State | null = null;
  let preflightBazarrRaw: string | null = null;
  if (existsSync(installDir)) {
    for (const rootFile of rootFilesToPreflight) {
      assertSafeSubpathNoSymlinks(installDir, join(installDir, rootFile), { allowMissing: true });
    }
    diskState = readStateOrExplain(installDir);
    // Preflight any existing Bazarr auth.apikey BEFORE creating install.log or
    // mutating .env/compose/state so an HTTP-header-incompatible key fails
    // cleanly without leaving a partially modified installation.
    if (state.services_enabled.includes("bazarr")) {
      const preflightBazarrPath = join(installDir, "config", "bazarr", "config", "config.yaml");
      try {
        preflightBazarrRaw = readRegularFileNoFollow(installDir, preflightBazarrPath);
      } catch (err: any) {
        if (err instanceof UnsafePathError) throw err;
        throw new Error(
          `Cannot read Bazarr configuration at ${preflightBazarrPath} (${err?.message ?? err}). ` +
            `Fix ownership to match PUID:PGID (for example: sudo chown ${state.puid}:${state.pgid} ${shellQuote(preflightBazarrPath)}) ` +
            `and re-run as that user.`,
        );
      }
      if (preflightBazarrRaw !== null && !isEmptyBazarrYaml(preflightBazarrRaw)) {
        const preflightSyntax = validateBazarrYamlForDynaconf(preflightBazarrRaw);
        if (!preflightSyntax.ok) {
          throw new Error(
            `Bazarr+ configuration at ${preflightBazarrPath} is invalid (${preflightSyntax.reason}). Fix ${preflightBazarrPath} or restore it from backup before re-running.`,
          );
        }
        const preflightSectionConflicts = findConflictingBazarrSections(preflightBazarrRaw);
        if (preflightSectionConflicts.length > 0) {
          throw new Error(
            `Bazarr+ config.yaml at ${preflightBazarrPath} has conflicting top-level key(s) (${preflightSectionConflicts.join(", ")}) that shadow or override lowercase Dynaconf sections; consolidate them under lowercase nested sections and re-run.`,
          );
        }
        const preflightKey = readExistingBazarrApiKey(preflightBazarrRaw);
        if (
          preflightKey &&
          (!isHttpHeaderSafeBazarrApiKey(preflightKey) ||
            (!hasEncryptedBazarrApiKey(preflightBazarrRaw) &&
              isDynaconfConverterDirective(preflightKey)))
        ) {
          throw new Error(
            `Bazarr+ auth.apikey in ${preflightBazarrPath} contains whitespace, control, non-ASCII characters, or a Dynaconf conversion directive that cannot be loaded and sent reliably in an X-API-KEY HTTP header. ` +
              `While Bazarr+ is stopped, replace auth.apikey in ${preflightBazarrPath} with a new 32-character hex value (for example: openssl rand -hex 16), then re-run.`,
          );
        }
      }
    }
  }
  // Preflight persisted and next Bazarr+ session_generation representability
  // BEFORE creating install.log or mutating .env, Caddyfile, state.json, or
  // admin.txt so a 4300-digit overflow never contaminates recovery state.
  if (state.services_enabled.includes("bazarr")) {
    const pfStateGen = parseSessionGenBigInt(state.bazarr_session_generation);
    const pfDiskStateGen = parseSessionGenBigInt(diskState?.bazarr_session_generation);
    const pfExpectedRestartGen = parseOptionalSessionGenBigInt(
      state.bazarr_restart_expected_session_generation ??
        diskState?.bazarr_restart_expected_session_generation,
    );
    let pfHighWaterGen = pfStateGen > pfDiskStateGen ? pfStateGen : pfDiskStateGen;
    assertRepresentableSessionGeneration(pfHighWaterGen, installDir, "persisted in state.json");
    if (pfExpectedRestartGen !== undefined) {
      assertRepresentableSessionGeneration(
        pfExpectedRestartGen,
        installDir,
        "persisted pending restart generation in state.json",
        "bazarr_restart_expected_session_generation",
      );
      if (pfExpectedRestartGen > pfHighWaterGen) {
        pfHighWaterGen = pfExpectedRestartGen;
      }
    }
    const pfExistingYaml =
      preflightBazarrRaw !== null && !isEmptyBazarrYaml(preflightBazarrRaw)
        ? preflightBazarrRaw
        : undefined;
    const pfRestartPending = Boolean(
      state.bazarr_restart_pending ?? diskState?.bazarr_restart_pending,
    );
    const pfExpectedAuthType =
      state.bazarr_restart_expected_auth_type !== undefined
        ? state.bazarr_restart_expected_auth_type
        : diskState?.bazarr_restart_expected_auth_type;
    const pfDiskAuthType =
      pfExistingYaml !== undefined ? readExistingBazarrAuthType(pfExistingYaml) : undefined;
    const pfLikelyRunning =
      pfExistingYaml !== undefined ||
      existsSync(join(installDir, "config", "bazarr", "db", "bazarr.db")) ||
      Boolean(diskState?.install_completed_at);
    const pfEpoch = BigInt(Math.max(Math.floor(d.now() / 1000), 1));
    const pfPlan = planBazarrSessionGeneration({
      highWaterGen: pfHighWaterGen,
      existingYaml: pfExistingYaml,
      prevDiskAuthType: pfDiskAuthType,
      existingBazarrLikelyRunning: pfLikelyRunning,
      bazarrRestartPending: pfRestartPending,
      bazarrRestartExpectedAuthType: pfExpectedAuthType,
      epochSec: pfEpoch,
    });
    assertRepresentableSessionGeneration(
      pfPlan.effectiveSessionGenForWrite,
      installDir,
      pfPlan.willEmitNextSessionGen ? "reserved for credential update" : "existing config.yaml",
    );
  }
  // Enforce ADMIN_USERNAME_RE on newly submitted usernames BEFORE creating
  // installDir or install.log, while allowing legacy installs to keep their
  // existing persisted username unchanged unless it starts with a Dynaconf
  // conversion directive that would break Bazarr+ startup.
  if (
    state.admin.username !== diskState?.admin.username &&
    !ADMIN_USERNAME_RE.test(state.admin.username)
  ) {
    throw new Error(
      "Invalid admin username: must be 1-64 characters using letters, digits, ., _, @, or -, and cannot start with @",
    );
  }
  if (
    state.services_enabled.includes("bazarr") &&
    isDynaconfConverterDirective(state.admin.username)
  ) {
    throw new Error(
      "Invalid admin username for Bazarr+: usernames starting with a Dynaconf directive (@int, @none, @str, @format, etc.) cannot be loaded literally by Bazarr+; choose a different username",
    );
  }

  mkdirSync(installDir, { recursive: true });
  for (const rootFile of rootFilesToPreflight) {
    assertSafeSubpathNoSymlinks(installDir, join(installDir, rootFile), { allowMissing: true });
  }
  const log = createLogger(logPath, {
    rootDir: installDir,
    uid: state.puid,
    gid: state.pgid,
  });
  const effectiveState: State = {
    ...state,
    ...(state.install_completed_at ?? diskState?.install_completed_at
      ? { install_completed_at: state.install_completed_at ?? diskState?.install_completed_at }
      : {}),
    ...(state.bazarr_providers_provisioned ?? diskState?.bazarr_providers_provisioned
      ? {
          bazarr_providers_provisioned: [
            ...(state.bazarr_providers_provisioned ?? diskState?.bazarr_providers_provisioned ?? []),
          ],
        }
      : {}),
    ...(state.bazarr_providers_pending_jobs ?? diskState?.bazarr_providers_pending_jobs
      ? {
          bazarr_providers_pending_jobs: {
            ...(state.bazarr_providers_pending_jobs ??
              diskState?.bazarr_providers_pending_jobs ??
              {}),
          },
        }
      : {}),
    ...(state.bazarr_legacy_translator_confirm_pending ??
    diskState?.bazarr_legacy_translator_confirm_pending
      ? { bazarr_legacy_translator_confirm_pending: true }
      : {}),
    ...(state.bazarr_legacy_translator_removed_at ?? diskState?.bazarr_legacy_translator_removed_at
      ? {
          bazarr_legacy_translator_removed_at:
            state.bazarr_legacy_translator_removed_at ??
            diskState?.bazarr_legacy_translator_removed_at,
        }
      : {}),
  };

  let bazarrConfigMerged = false;
  let bazarrConfigWritten = false;
  let bazarrConfigWrittenAtMs = 0;
  let legacyConfirmPending = Boolean(effectiveState.bazarr_legacy_translator_confirm_pending);
  let legacyRemovedAtIso: string | undefined = effectiveState.bazarr_legacy_translator_removed_at;
  let bazarrProvidersProvisioned: string[] | undefined = effectiveState.bazarr_providers_provisioned
    ? [...effectiveState.bazarr_providers_provisioned]
    : undefined;
  let bazarrProvidersPendingJobs: Record<string, PendingHubJob> = {};
  for (const [k, v] of Object.entries(effectiveState.bazarr_providers_pending_jobs ?? {})) {
    bazarrProvidersPendingJobs[k] = { ...v };
  }
  // Capture pre-start Bazarr database existence ONCE before Docker starts so
  // Bazarr+ creating db/bazarr.db on first boot cannot flip Step 12b2b from
  // "install" to "update". Also treat an explicit persisted provider history
  // array without install_completed_at (e.g. first install crashed after
  // compose up created db/bazarr.db) as NOT pre-history so resume keeps
  // fresh-install semantics until providers are provisioned.
  const hadExplicitProviderHistory = effectiveState.bazarr_providers_provisioned !== undefined;
  const hadExistingBazarrDb = existsSync(
    join(installDir, "config", "bazarr", "db", "bazarr.db"),
  );
  const isLegacyPreHistoryBazarr = () =>
    !hadExplicitProviderHistory &&
    (hadExistingBazarrDb || (bazarrConfigMerged && Boolean(effectiveState.install_completed_at)));

  const services = getServicesByIds(state.services_enabled);

  // Mutable install-time state
  const apiKeys: Record<string, string> = { ...state.api_keys };
  // Captured once from the injected clock so snapshots and tests stay consistent.
  const installStartedAt = new Date(d.now()).toISOString();
  let bcryptPassword = "";
  let pbkdf2Hash = "";
  let bazarrHash = "";
  let hostIp = "localhost";
  // Long-lived secrets: reuse whatever a prior install persisted so a
  // reconfigure/resume does NOT rotate them. The Flask secret backs Bazarr's
  // sessions; any legacy translator_encryption_key from a pre-2.8 install is
  // preserved if present, without minting a new one for fresh 2.8+ installs
  // (AI translation now runs in-process inside Bazarr+).
  const secrets: State["secrets"] = { ...(state.secrets ?? {}) };
  const legacyEncryptionKey =
    secrets.translator_encryption_key ??
    readSecretFromFile(join(installDir, ".env"), /^ENCRYPTION_KEY=(.+)$/m, installDir);
  if (legacyEncryptionKey) {
    secrets.translator_encryption_key = legacyEncryptionKey;
  }
  // Preserve any legacy OPENROUTER_API_KEY already present in .env so a
  // reconfigure never silently discards it before the user copies it into
  // Bazarr+ 2.8+'s in-process Translation page.
  const legacyOpenrouterApiKey = readSecretFromFile(
    join(installDir, ".env"),
    /^OPENROUTER_API_KEY=(.+)$/m,
    installDir,
  );
  let existingBazarrFlaskSecret: string | undefined;
  try {
    const rawBazarrCfg = readRegularFileNoFollow(
      installDir,
      join(installDir, "config", "bazarr", "config", "config.yaml"),
    );
    if (rawBazarrCfg !== null) {
      existingBazarrFlaskSecret = readExistingBazarrFlaskSecret(rawBazarrCfg);
    }
  } catch (err) {
    if (err instanceof UnsafePathError) throw err;
  }
  const persistedFlaskSecret = isValidBazarrFlaskSecret(secrets.bazarr_flask_secret)
    ? secrets.bazarr_flask_secret
    : undefined;
  const bazarrFlaskSecret =
    existingBazarrFlaskSecret ??
    persistedFlaskSecret ??
    generateApiKey();
  secrets.bazarr_flask_secret = bazarrFlaskSecret;

  // Step 1: Create storage layout (primary root + tv/movies subdirs inside each
  // extra path so reconfigures that add drives also get their layout).
  await runStep("Create storage layout", onStep, log, async () => {
    createStorageLayout(state.storage_root, state.puid, state.pgid, state.extra_paths);
  });

  // Step 2: Generate API keys for services that declare apiKeyEnv
  await runStep("Generate API keys", onStep, log, async () => {
    for (const svc of services) {
      if (svc.apiKeyEnv && !apiKeys[svc.id]) {
        apiKeys[svc.id] = generateApiKey();
      }
    }
  });

  // Step 3: Hash admin password
  await runStep("Hash admin password", onStep, log, async () => {
    [bcryptPassword, pbkdf2Hash] = await Promise.all([
      bcryptHash(adminPassword),
      Promise.resolve(qbitPbkdf2Hash(adminPassword)),
    ]);
    bazarrHash = bazarrPbkdf2Hash(adminPassword);
  });

  // Step 4: Mark existing installs as in-progress before rewriting any files on
  // disk so a failure in Step 4b/Step 8 (after .env/compose changed) is still
  // surfaced by `arrstack doctor`, then write .env (atomic no-follow, mode 600).
  if (diskState !== null) {
    try {
      writeState(installDir, {
        ...diskState,
        install_started_at: installStartedAt,
        install_in_progress: true,
      });
    } catch (err) {
      log.warn("state-write", `could not mark reconfigure in-progress: ${(err as Error).message}`);
    }
  }
  await runStep("Write .env", onStep, log, async () => {
    const content = renderEnvFile({
      puid: state.puid,
      pgid: state.pgid,
      timezone: state.timezone,
      installDir,
      storageRoot: state.storage_root,
      adminUsername: state.admin.username,
      adminPassword,
      apiKeys,
      cfApiToken:
        state.remote_access.mode === "cloudflare"
          ? state.remote_access.token
          : undefined,
      duckdnsToken:
        state.remote_access.mode === "duckdns"
          ? state.remote_access.token
          : undefined,
      encryptionKey: legacyEncryptionKey,
      ...(legacyOpenrouterApiKey ? { openrouterApiKey: legacyOpenrouterApiKey } : {}),
    });
    atomicWriteFileExclusive(join(installDir, ".env"), content, {
      mode: 0o600,
      uid: state.puid,
      gid: state.pgid,
      rootDir: installDir,
    });
  });

  // Step 4b: NordVPN token -> WireGuard key. The wizard lets users paste their
  // NordVPN access token (easier and safer than extracting the key by hand);
  // gluetun needs the derived NordLynx private key, so resolve it before
  // rendering compose. A value that already looks like a WG key is passed
  // through unchanged, so power users who extracted it themselves still work.
  let effectiveVpn = state.vpn;
  if (
    state.vpn.enabled &&
    state.vpn.provider === "nordvpn" &&
    state.vpn.private_key &&
    isNordVpnToken(state.vpn.private_key)
  ) {
    await runStep("Derive NordVPN WireGuard key", onStep, log, async () => {
      effectiveVpn = await resolveVpnWireguardKey(state.vpn);
    });
  }

  // Step 5: Render docker-compose.yml (atomic no-follow, mode 600 because it
  // embeds Servarr API keys and potentially the WireGuard private key).
  await runStep("Render docker-compose.yml", onStep, log, async () => {
    const content = renderCompose(services, {
      installDir,
      storageRoot: state.storage_root,
      extraPaths: state.extra_paths,
      puid: state.puid,
      pgid: state.pgid,
      timezone: state.timezone,
      apiKeys,
      gpu: state.gpu,
      vpn: effectiveVpn,
      remoteMode: state.remote_access.mode,
    });
    atomicWriteFileExclusive(join(installDir, "docker-compose.yml"), content, {
      mode: 0o600,
      uid: state.puid,
      gid: state.pgid,
      rootDir: installDir,
    });
  });

  // Step 6: Render Caddyfile (atomic no-follow; persist caddy_recreate_pending
  // before replacing an existing Caddyfile so interrupted runs or failed
  // recreations still force-recreate caddy on the next run to mount the new inode).
  let caddyRecreatePending = Boolean(state.caddy_recreate_pending ?? diskState?.caddy_recreate_pending);
  let bazarrRestartPending = Boolean(state.bazarr_restart_pending ?? diskState?.bazarr_restart_pending);
  let bazarrRestartExpectedAuthType: "form" | "basic" | null | undefined =
    state.bazarr_restart_expected_auth_type !== undefined
      ? state.bazarr_restart_expected_auth_type
      : diskState?.bazarr_restart_expected_auth_type;
  const stateSessionGen = parseSessionGenBigInt(state.bazarr_session_generation);
  const diskSessionGen = parseSessionGenBigInt(diskState?.bazarr_session_generation);
  let bazarrSessionGen: bigint = stateSessionGen > diskSessionGen ? stateSessionGen : diskSessionGen;
  let bazarrRestartExpectedSessionGen: bigint | undefined = parseOptionalSessionGenBigInt(
    state.bazarr_restart_expected_session_generation ??
      diskState?.bazarr_restart_expected_session_generation,
  );
  if (
    bazarrRestartExpectedSessionGen !== undefined &&
    bazarrRestartExpectedSessionGen > bazarrSessionGen
  ) {
    bazarrSessionGen = bazarrRestartExpectedSessionGen;
  }
  if (state.services_enabled.includes("bazarr")) {
    assertRepresentableSessionGeneration(bazarrSessionGen, installDir, "persisted in state.json");
    if (bazarrRestartExpectedSessionGen !== undefined) {
      assertRepresentableSessionGeneration(
        bazarrRestartExpectedSessionGen,
        installDir,
        "persisted pending restart generation in state.json",
        "bazarr_restart_expected_session_generation",
      );
    }
  }
  let lastBazarrWriteOpts: BazarrConfigOptions | null = null;
  let lastBazarrMergeOpts: MergeBazarrConfigOptions | null = null;
  let writtenBazarrAuthType: "form" | "basic" | null | undefined;
  await runStep("Render Caddyfile", onStep, log, async () => {
    const caddyfilePath = join(installDir, "Caddyfile");
    const prevCaddyfile = readRegularFileNoFollow(installDir, caddyfilePath);
    const content = renderCaddyfile(services, {
      mode: state.remote_access.mode === "none" ? "none" : state.remote_access.mode,
      domain: state.remote_access.domain,
      localDns: state.local_dns,
      vpn: { enabled: effectiveVpn.enabled },
    });
    if (prevCaddyfile !== content) {
      if (state.services_enabled.includes("caddy")) {
        // Only mark caddy_recreate_pending when replacing an existing Caddyfile
        // or when a Caddy container already exists (e.g. host Caddyfile deleted
        // while Caddy stayed running). A brand-new install with no existing
        // Caddy container should not restart Caddy immediately after `up -d`
        // (which can interrupt a first DNS-01 ACME certificate request).
        let caddyContainerExists = false;
        if (prevCaddyfile === null) {
          const composeFileForCaddyCheck = join(installDir, "docker-compose.yml");
          const psCaddy = await d.execFn(
            ["docker", "compose", "-f", composeFileForCaddyCheck, "ps", "-aq", "caddy"],
            { timeoutMs: 15_000 },
          );
          if (!psCaddy.ok) {
            log.warn(
              "caddy",
              `could not inspect existing caddy container (${psCaddy.stderr.trim() || `exit ${psCaddy.code}`}); scheduling caddy recreate defensively`,
            );
            caddyContainerExists = true;
          } else {
            caddyContainerExists = psCaddy.stdout.trim().length > 0;
          }
        }
        if (prevCaddyfile !== null || caddyContainerExists) {
          caddyRecreatePending = true;
          const freshBazarrHistory =
            diskState === null &&
            state.services_enabled.includes("bazarr") &&
            !hadExplicitProviderHistory &&
            !hadExistingBazarrDb &&
            !effectiveState.install_completed_at;
          const baseForPending = diskState ?? {
            ...effectiveState,
            ...(freshBazarrHistory ? { bazarr_providers_provisioned: [] } : {}),
            api_keys: apiKeys,
            secrets,
          };
          writeState(installDir, {
            ...baseForPending,
            install_started_at: installStartedAt,
            install_in_progress: true,
            caddy_recreate_pending: true,
          });
        }
      }
      atomicWriteFileExclusive(caddyfilePath, content, {
        mode: 0o644,
        uid: state.puid,
        gid: state.pgid,
        rootDir: installDir,
      });
    }
  });

  // Step 6b: Materialize Caddy build context with xcaddy Dockerfile so the
  // cloudflare and duckdns DNS plugins are available for DNS-01 ACME.
  await runStep("Render Caddy Dockerfile", onStep, log, async () => {
    const caddyDir = join(installDir, "caddy");
    ensureDirNoFollow(installDir, caddyDir);
    atomicWriteFileExclusive(join(caddyDir, "Dockerfile"), getTemplateSource("caddy.Dockerfile"), {
      mode: 0o644,
      rootDir: installDir,
    });
  });

  // Step 7: Pre-write service configs
  await runStep("Pre-write service configs", onStep, log, async () => {
    // Pre-create every enabled service's config dir owned by PUID/PGID so
    // containers running as that uid can write into their bind mount. If
    // Docker auto-creates the dir instead, it lands as root:root and the
    // container hits EACCES on first write (e.g. jellyseerr logs).
    for (const svc of services) {
      const configDir = join(installDir, "config", svc.id);
      ensureDirNoFollow(installDir, configDir);
      chownDirNoFollow(installDir, configDir, state.puid, state.pgid);
      if (svc.id === "caddy") {
        prepareCaddyAutosaveDir(installDir, configDir, state.puid, state.pgid, log);
      }
    }

    const servarrIds = ["sonarr", "radarr", "prowlarr", "lidarr", "readarr"] as const;
    for (const id of servarrIds) {
      const svc = services.find((s) => s.id === id);
      if (!svc) continue;
      const configDir = join(installDir, "config", id);
      const xml = renderServarrConfig({ apiKey: apiKeys[id] ?? generateApiKey() });
      atomicWriteFileExclusive(join(configDir, "config.xml"), xml, {
        mode: 0o600,
        uid: state.puid,
        gid: state.pgid,
        rootDir: installDir,
      });
    }

    const bazarrSvc = services.find((s) => s.id === "bazarr");
    if (bazarrSvc) {
      // Bazarr reads its config from $CONFIG_DIR/config/config.yaml (note the
      // nested config/ dir — see bazarr/app/config.py:507). Our bind mount is
      // installDir/config/bazarr -> /config inside the container, so on the
      // host we need to write to installDir/config/bazarr/config/config.yaml.
      const bazarrConfigDir = join(installDir, "config", "bazarr", "config");
      // Create and chown config/bazarr/config strictly through pinned directory
      // FDs (O_NOFOLLOW) so symlinked ancestors (config, config/bazarr, or
      // config/bazarr/config) are rejected before touching anything external.
      ensureDirNoFollow(installDir, bazarrConfigDir);
      chownDirNoFollow(installDir, bazarrConfigDir, state.puid, state.pgid);
      // Generate Bazarr's own API key once and keep it in apiKeys so both the
      // config.yaml and the post-install wiring call (configureBazarrLanguages)
      // use the same value. If an existing config.yaml already carries an
      // apikey, reuse it so reconfigure stays authenticated.
      const bazarrConfigPath = join(bazarrConfigDir, "config.yaml");
      const rawExistingBazarrYaml = readRegularFileNoFollow(installDir, bazarrConfigPath);
      const existingBazarrYaml =
        rawExistingBazarrYaml !== null && !isEmptyBazarrYaml(rawExistingBazarrYaml)
          ? rawExistingBazarrYaml
          : undefined;
      const existingBazarrApiKey =
        existingBazarrYaml !== undefined
          ? readExistingBazarrApiKey(existingBazarrYaml)
          : undefined;
      const existingKeyEncrypted =
        existingBazarrYaml !== undefined && hasEncryptedBazarrApiKey(existingBazarrYaml);
      const hasUsableStoredBazarrKey =
        typeof apiKeys["bazarr"] === "string" &&
        !isEncryptedBazarrSecret(apiKeys["bazarr"]) &&
        isHttpHeaderSafeBazarrApiKey(apiKeys["bazarr"]) &&
        !isDynaconfConverterDirective(apiKeys["bazarr"]);
      let forceApiKey = false;
      if (existingBazarrApiKey) {
        if (
          !isHttpHeaderSafeBazarrApiKey(existingBazarrApiKey) ||
          (!existingKeyEncrypted && isDynaconfConverterDirective(existingBazarrApiKey))
        ) {
          throw new Error(
            `Bazarr+ auth.apikey in ${bazarrConfigPath} contains whitespace, control, non-ASCII characters, or a Dynaconf conversion directive that cannot be loaded and sent reliably in an X-API-KEY HTTP header. ` +
              `While Bazarr+ is stopped, replace auth.apikey in ${bazarrConfigPath} with a new 32-character hex value (for example: openssl rand -hex 16), then re-run.`,
          );
        }
        // Prefer the live key from config.yaml (plaintext or decrypted Fernet
        // enc:v1:...) over a potentially stale key in state.json so a key
        // rotated in the Bazarr+ UI is adopted, never overwritten.
        apiKeys["bazarr"] = existingBazarrApiKey;
      } else if (existingKeyEncrypted) {
        // config.yaml holds ciphertext that could not be decrypted locally
        // (e.g. legacy URLSafeSerializer or missing secrets_encryption_key).
        // Never resurrect a potentially revoked stored key: validate it against
        // the running API first, and only mint a brand-new key if rejected or
        // absent/unusable.
        if (!hasUsableStoredBazarrKey) {
          apiKeys["bazarr"] = generateApiKey();
          forceApiKey = true;
          log.info(
            "bazarr-config",
            "minted fresh Bazarr API key to replace undecryptable ciphertext (state had no usable stored key)",
          );
        } else {
          const probe = await probeStoredBazarrApiKey(apiKeys["bazarr"]);
          if (probe === "rejected") {
            apiKeys["bazarr"] = generateApiKey();
            forceApiKey = true;
            log.warn(
              "bazarr-config",
              "stored Bazarr API key was rejected by the running API while config.yaml ciphertext could not be decrypted; minted a fresh replacement key instead of restoring the rejected key",
            );
          } else if (probe === "unreachable") {
            log.warn(
              "bazarr-config",
              "preserving undecryptable encrypted auth.apikey in config.yaml because Bazarr+ is not reachable to verify the stored key",
            );
          }
        }
      } else if (!hasUsableStoredBazarrKey) {
        apiKeys["bazarr"] = generateApiKey();
        forceApiKey = existingBazarrYaml !== undefined;
      }
      // When recreating a missing/empty config.yaml over an existing Bazarr+
      // database (unless this is an interrupted fresh install whose Step 8b
      // already persisted explicit empty [] history without completion), render
      // `enabled_providers: []` so Bazarr+ startup seeding does not re-enable
      // disabled providers or resurrect removed ones.
      const isRecoveringExistingBazarrDb =
        hadExistingBazarrDb &&
        (!hadExplicitProviderHistory ||
          Boolean(effectiveState.install_completed_at) ||
          (bazarrProvidersProvisioned !== undefined && bazarrProvidersProvisioned.length > 0));
      const prevDiskAuthType =
        existingBazarrYaml !== undefined
          ? readExistingBazarrAuthType(existingBazarrYaml)
          : undefined;
      if (
        bazarrRestartPending &&
        bazarrRestartExpectedAuthType === undefined &&
        prevDiskAuthType === null
      ) {
        throw new Error(
          `Bazarr+ config.yaml has auth.type: null while a legacy bazarr_restart_pending marker has no recorded expected auth mode. ` +
            `Confirm whether disabled authentication is intentional: set auth.type to "form" or "basic" in ${bazarrConfigPath} ` +
            `(to keep authentication enabled), or set "bazarr_restart_expected_auth_type": null in ${join(installDir, "state.json")} ` +
            `before re-running: arrstack install --resume --install-dir ${shellQuote(installDir)}`,
        );
      }
      if (
        bazarrRestartPending &&
        bazarrRestartExpectedAuthType === null &&
        prevDiskAuthType !== undefined &&
        prevDiskAuthType !== null
      ) {
        throw new Error(
          `Bazarr+ config.yaml has auth.type: ${JSON.stringify(prevDiskAuthType)} while bazarr_restart_pending expects auth.type: null. ` +
            `To keep authentication enabled, update "bazarr_restart_expected_auth_type" to ${JSON.stringify(prevDiskAuthType)} in ${join(installDir, "state.json")}; ` +
            `otherwise disable authentication in the Bazarr+ UI (or stop the bazarr container before setting auth.type: null in ${bazarrConfigPath}) ` +
            `and re-run: arrstack install --resume --install-dir ${shellQuote(installDir)}`,
        );
      }
      // Compute and validate the next session_generation BEFORE mutating
      // admin.txt or state.json so a 4300-digit overflow never contaminates
      // persisted recovery state.
      const existingBazarrLikelyRunning =
        existingBazarrYaml !== undefined ||
        hadExistingBazarrDb ||
        Boolean(diskState?.install_completed_at);
      const epochSec = BigInt(Math.max(Math.floor(d.now() / 1000), 1));
      const {
        forceAuthTypeOnResume,
        expectedAuthTypeForWrite,
        willEmitNextSessionGen,
        effectiveSessionGenForWrite,
      } = planBazarrSessionGeneration({
        highWaterGen: bazarrSessionGen,
        existingYaml: existingBazarrYaml,
        prevDiskAuthType,
        existingBazarrLikelyRunning,
        bazarrRestartPending,
        bazarrRestartExpectedAuthType,
        epochSec,
      });
      if (forceAuthTypeOnResume !== undefined) {
        const diskSummary =
          existingBazarrYaml === undefined
            ? "missing or empty config.yaml"
            : `on-disk auth.type ${prevDiskAuthType === undefined ? "(missing/invalid)" : JSON.stringify(prevDiskAuthType)}`;
        log.warn(
          "bazarr-config",
          `restoring pending expected auth.type ${JSON.stringify(forceAuthTypeOnResume)} over ${diskSummary}`,
        );
      } else if (
        bazarrRestartPending &&
        bazarrRestartExpectedAuthType === null &&
        existingBazarrYaml !== undefined &&
        prevDiskAuthType === undefined
      ) {
        log.warn(
          "bazarr-config",
          'pending restart expected auth.type null, but existing config.yaml has a missing or invalid auth.type; normalizing to "form" for safety',
        );
      }
      assertRepresentableSessionGeneration(
        effectiveSessionGenForWrite,
        installDir,
        willEmitNextSessionGen ? "reserved for credential update" : "existing config.yaml",
      );
      // Persist admin.txt, reserve the next bazarr_session_generation durably,
      // AND persist bazarr_restart_pending BEFORE rewriting Bazarr config.yaml
      // so a failure anywhere between Step 7 and Step 8b can never leave
      // admin.txt stale, lose the restart obligation, or reissue a generation.
      writeAdminCredentials(installDir, state.admin.username, adminPassword, installStartedAt, {
        uid: state.puid,
        gid: state.pgid,
      });
      if (effectiveSessionGenForWrite > bazarrSessionGen) {
        bazarrSessionGen = effectiveSessionGenForWrite;
      }
      const persistStep7BazarrState = (): void => {
        const freshBazarrHistory =
          diskState === null &&
          !hadExplicitProviderHistory &&
          !hadExistingBazarrDb &&
          !effectiveState.install_completed_at;
        const baseForPreWrite = diskState ?? {
          ...effectiveState,
          ...(freshBazarrHistory ? { bazarr_providers_provisioned: [] } : {}),
          api_keys: apiKeys,
          secrets,
        };
        const {
          bazarr_restart_expected_session_generation: _prevPreWriteExpectedGen,
          ...preWriteRest
        } = baseForPreWrite;
        writeState(installDir, {
          ...preWriteRest,
          // Keep state.json's admin.username synchronized with admin.txt before
          // Step 7 rewrites Bazarr config.yaml so an interrupted username change
          // resumes with the new username rather than reverting to diskState.
          admin: { ...baseForPreWrite.admin, username: state.admin.username },
          ...(caddyRecreatePending ? { caddy_recreate_pending: true } : {}),
          ...(bazarrRestartPending ? { bazarr_restart_pending: true } : {}),
          ...(bazarrRestartPending && bazarrRestartExpectedAuthType !== undefined
            ? { bazarr_restart_expected_auth_type: bazarrRestartExpectedAuthType }
            : {}),
          ...(bazarrRestartPending && bazarrRestartExpectedSessionGen !== undefined
            ? {
                bazarr_restart_expected_session_generation: serializeSessionGen(
                  bazarrRestartExpectedSessionGen,
                ),
              }
            : {}),
          ...(bazarrSessionGen > 0n
            ? { bazarr_session_generation: serializeSessionGen(bazarrSessionGen) }
            : {}),
          install_started_at: installStartedAt,
          install_in_progress: true,
        });
      };
      if (existingBazarrLikelyRunning || bazarrSessionGen > 0n) {
        if (existingBazarrLikelyRunning) {
          bazarrRestartPending = true;
          bazarrRestartExpectedAuthType = expectedAuthTypeForWrite;
          bazarrRestartExpectedSessionGen =
            expectedAuthTypeForWrite !== null && effectiveSessionGenForWrite > 0n
              ? effectiveSessionGenForWrite
              : undefined;
        }
        persistStep7BazarrState();
      }
      const bazarrWriteOpts: BazarrConfigOptions = {
        username: state.admin.username,
        passwordHash: bazarrHash,
        bazarrApiKey: apiKeys["bazarr"],
        flaskSecretKey: bazarrFlaskSecret,
        sonarrApiKey: apiKeys["sonarr"] ?? "",
        radarrApiKey: apiKeys["radarr"] ?? "",
        emptyEnabledProviders: isRecoveringExistingBazarrDb,
        authType: expectedAuthTypeForWrite,
        sessionGeneration: effectiveSessionGenForWrite,
      };
      const bazarrMergeOpts: MergeBazarrConfigOptions = {
        forceApiKey,
        syncCredentials: true,
        ...(forceAuthTypeOnResume ? { forceAuthType: forceAuthTypeOnResume } : {}),
      };
      lastBazarrWriteOpts = bazarrWriteOpts;
      lastBazarrMergeOpts = bazarrMergeOpts;
      const writeRes = d.writeBazarrConfigFn(
        bazarrConfigPath,
        bazarrWriteOpts,
        state.puid,
        state.pgid,
        bazarrMergeOpts,
        installDir,
      );
      const outcome = writeRes.outcome;
      writtenBazarrAuthType = writeRes.authType;
      if (writtenBazarrAuthType !== expectedAuthTypeForWrite) {
        throw new Error(
          `Bazarr+ config.yaml auth.type (${JSON.stringify(writtenBazarrAuthType)}) does not match expected auth.type (${JSON.stringify(expectedAuthTypeForWrite)}) after write`,
        );
      }
      // Promote and persist the validated generation emitted by the writer
      // IMMEDIATELY BEFORE reading back from disk so a failed readback or
      // concurrent overwrite between atomic write and readback can never lose
      // the durable high-water mark or restart threshold.
      let writerGenPromoted = false;
      if (writeRes.sessionGeneration !== undefined && writeRes.sessionGeneration > bazarrSessionGen) {
        bazarrSessionGen = writeRes.sessionGeneration;
        writerGenPromoted = true;
      }
      let writerThresholdPromoted = false;
      if (
        writtenBazarrAuthType !== null &&
        bazarrSessionGen > (bazarrRestartExpectedSessionGen ?? 0n)
      ) {
        bazarrRestartExpectedSessionGen = bazarrSessionGen;
        writerThresholdPromoted = true;
      }
      if (writerGenPromoted || (writerThresholdPromoted && bazarrRestartPending)) {
        persistStep7BazarrState();
      }
      // Independently verify the on-disk auth.type before permitting Compose
      // deployment so a concurrent replacement changing auth.type (for example
      // to `null`) cannot reach `docker compose up`, while also folding any
      // even higher generation observed on readback.
      const writtenBazarrYaml = readRegularFileNoFollow(installDir, bazarrConfigPath);
      const readbackGen =
        writtenBazarrYaml !== null
          ? readExistingBazarrSessionGeneration(writtenBazarrYaml)
          : undefined;
      if (readbackGen !== undefined && readbackGen > bazarrSessionGen) {
        bazarrSessionGen = readbackGen;
        if (writtenBazarrAuthType !== null) {
          bazarrRestartExpectedSessionGen = readbackGen;
        }
        persistStep7BazarrState();
      }
      const readbackAuthType =
        writtenBazarrYaml !== null ? readExistingBazarrAuthType(writtenBazarrYaml) : undefined;
      if (writtenBazarrYaml === null || readbackAuthType !== expectedAuthTypeForWrite) {
        throw new Error(
          `Bazarr+ config.yaml auth.type (${JSON.stringify(readbackAuthType)}) does not match expected auth.type (${JSON.stringify(expectedAuthTypeForWrite)}) on disk after write`,
        );
      }
      bazarrConfigMerged = outcome === "merged";
      bazarrConfigWritten = true;
      bazarrConfigWrittenAtMs = d.now();
      log.info("bazarr-config", `${outcome} ${bazarrConfigPath} (mode 0600)`);
      if (isRecoveringExistingBazarrDb && outcome === "created") {
        log.warn(
          "bazarr-config",
          "recreated config.yaml over an existing Bazarr+ database with enabled_providers: [] to avoid re-enabling disabled or removed providers; re-enable your desired subtitle providers in Bazarr+ Settings > Providers",
        );
      }
    }

    const qbitSvc = services.find((s) => s.id === "qbittorrent");
    if (qbitSvc) {
      const configDir = join(installDir, "config", "qbittorrent");
      const conf = renderQbitConfig({
        username: state.admin.username,
        pbkdf2Hash,
      });
      atomicWriteFileExclusive(join(configDir, "qBittorrent.conf"), conf, {
        mode: 0o600,
        uid: state.puid,
        gid: state.pgid,
        rootDir: installDir,
      });
    }

    const recyclarrSvc = services.find((s) => s.id === "recyclarr");
    if (recyclarrSvc) {
      const configDir = join(installDir, "config", "recyclarr");
      const yml = renderRecyclarrConfig({
        sonarrApiKey: apiKeys["sonarr"] ?? "",
        radarrApiKey: apiKeys["radarr"] ?? "",
      });
      atomicWriteFileExclusive(join(configDir, "recyclarr.yml"), yml, {
        mode: 0o600,
        uid: state.puid,
        gid: state.pgid,
        rootDir: installDir,
      });
    }

    const jellyfinSvc = services.find((s) => s.id === "jellyfin");
    if (jellyfinSvc) {
      const configDir = join(installDir, "config", "jellyfin");
      const xml = renderJellyfinEncoding({
        vendor: state.gpu.vendor,
        // state.gpu.device_name is the lspci string (e.g. "Intel ... Iris Xe"),
        // not a /dev path, so do not pass it as devicePath. Default (renderD128)
        // is the right answer for single-GPU hosts.
      });
      atomicWriteFileExclusive(join(configDir, "encoding.xml"), xml, {
        mode: 0o644,
        uid: state.puid,
        gid: state.pgid,
        rootDir: installDir,
      });
    }
  });

  // Step 8: If local DNS enabled, render dnsmasq.conf
  if (state.local_dns.enabled) {
    await runStep("Render dnsmasq.conf", onStep, log, async () => {
      hostIp = await d.getHostIpFn();
      const content = renderDnsmasqConf({
        tld: state.local_dns.tld,
        hostIp,
      });
      const configDir = join(installDir, "config", "dnsmasq");
      ensureDirNoFollow(installDir, configDir);
      atomicWriteFileExclusive(join(configDir, "dnsmasq.conf"), content, {
        mode: 0o644,
        rootDir: installDir,
      });
    });
  } else {
    hostIp = await d.getHostIpFn();
  }

  // Step 8b: Persist a resumable state snapshot BEFORE any docker work. The
  // docker steps below (image pull/build, compose up, health gate) are where
  // installs most often fail (bad VPN creds, image pull errors, a service that
  // never goes healthy). Writing state.json here means a failed run leaves a
  // complete, resumable file, so `arrstack install` repopulates the wizard from
  // it instead of making the user retype every answer. All API keys are
  // generated by this point. The final write at the end stamps completion.
  const persistSnapshotState = (): void => {
    const {
      bazarr_legacy_translator_confirm_pending: _prevPending,
      bazarr_legacy_translator_removed_at: _prevRemovedAt,
      bazarr_providers_provisioned: _prevProv,
      bazarr_providers_pending_jobs: _prevJobs,
      install_in_progress: _prevInProg,
      caddy_recreate_pending: _prevCaddyPending,
      bazarr_restart_pending: _prevBazarrRestartPending,
      bazarr_restart_expected_auth_type: _prevBazarrRestartAuthType,
      bazarr_restart_expected_session_generation: _prevBazarrRestartGen,
      bazarr_session_generation: _prevBazarrSessionGen,
      ...baseState
    } = effectiveState;
    const hasPendingJobs = Object.keys(bazarrProvidersPendingJobs).length > 0;
    writeState(installDir, {
      ...baseState,
      ...(legacyConfirmPending ? { bazarr_legacy_translator_confirm_pending: true } : {}),
      ...(legacyConfirmPending && legacyRemovedAtIso
        ? { bazarr_legacy_translator_removed_at: legacyRemovedAtIso }
        : {}),
      ...(bazarrProvidersProvisioned !== undefined
        ? { bazarr_providers_provisioned: bazarrProvidersProvisioned }
        : {}),
      ...(hasPendingJobs ? { bazarr_providers_pending_jobs: bazarrProvidersPendingJobs } : {}),
      ...(caddyRecreatePending ? { caddy_recreate_pending: true } : {}),
      ...(bazarrRestartPending ? { bazarr_restart_pending: true } : {}),
      ...(bazarrRestartPending && bazarrRestartExpectedAuthType !== undefined
        ? { bazarr_restart_expected_auth_type: bazarrRestartExpectedAuthType }
        : {}),
      ...(bazarrRestartPending && bazarrRestartExpectedSessionGen !== undefined
        ? {
            bazarr_restart_expected_session_generation: serializeSessionGen(
              bazarrRestartExpectedSessionGen,
            ),
          }
        : {}),
      ...(bazarrSessionGen > 0n
        ? { bazarr_session_generation: serializeSessionGen(bazarrSessionGen) }
        : {}),
      api_keys: apiKeys,
      secrets,
      install_started_at: installStartedAt,
      install_in_progress: true,
    });
  };

  await runStep("Write state snapshot", onStep, log, async () => {
    // Initialize explicit empty provisioning history for brand-new Bazarr
    // instances before Docker/Hub work so a transient Hub failure on first
    // install persists [] rather than undefined (which update mode treats as
    // a legacy pre-history install).
    if (
      state.services_enabled.includes("bazarr") &&
      bazarrProvidersProvisioned === undefined &&
      !isLegacyPreHistoryBazarr()
    ) {
      bazarrProvidersProvisioned = [];
    }
    persistSnapshotState();
    // Persist the admin password early (atomic no-follow, mode 600). state.json
    // never stores it, so without this a resumed install would generate a *new*
    // password, rewrite qBittorrent.conf with a new hash, and then fail to log
    // into the qbit container still running from the failed attempt.
    writeAdminCredentials(installDir, state.admin.username, adminPassword, installStartedAt, {
      uid: state.puid,
      gid: state.pgid,
    });
  });

  // Step 9a: Prepare custom Caddy image (only when remote mode needs DNS
  // plugins). Try the prebuilt ghcr image first, fall back to local xcaddy
  // build when the pull fails or returns unauthorized.
  if (state.remote_access.mode !== "none") {
    await runStep("Prepare Caddy image", onStep, log, async () => {
      const prebuiltRef = "ghcr.io/lavx/arrstack-caddy:latest";
      log.info("caddy", `trying ${prebuiltRef}`);
      const pull = await d.execFn(["docker", "pull", prebuiltRef], { timeoutMs: 300_000 });
      if (pull.ok) {
        log.info("caddy", `fetched ${prebuiltRef} from ghcr`);
        return;
      }
      log.info("caddy", "ghcr pull failed, falling back to local xcaddy build");
      const build = await d.execFn(
        ["docker", "compose", "-f", join(installDir, "docker-compose.yml"), "build", "caddy"],
        { timeoutMs: 600_000 }
      );
      if (!build.ok) {
        throw new Error(`caddy build fallback failed: ${build.stderr}`);
      }
    });
  }

  // Step 9b: docker compose pull. --ignore-buildable skips services that
  // have a build: block (caddy in remote modes) since we already handled
  // that above. In LAN mode nothing has a build block and everything pulls
  // normally.
  await runStep("docker compose pull", onStep, log, async () => {
    const result = await d.execFn(
      [
        "docker", "compose", "-f", join(installDir, "docker-compose.yml"),
        "pull", "--ignore-buildable",
      ],
      { timeoutMs: 600_000 }
    );
    if (!result.ok) {
      throw new Error(`docker compose pull failed: ${result.stderr}`);
    }
  });

  // Step 10: docker compose up -d --remove-orphans (timeout 2 min).
  // --remove-orphans ensures disabling optional sidecars (such as
  // bazarr-docker-proxy) or retiring old services during reconfigure stops and
  // removes them immediately instead of leaving privileged containers running.
  await runStep("docker compose up", onStep, log, async () => {
    const composeFile = join(installDir, "docker-compose.yml");
    await assertNoForeignProjectContainers(installDir, d.execFn, "docker compose up");
    const preLegacy = await captureOwnedLegacyTranslatorContainers(installDir, d.execFn);
    if (!preLegacy.ok) {
      log.warn("bazarr-migration", `could not inspect legacy translator containers before up: ${preLegacy.error}`);
    }

    const result = await d.execFn(
      ["docker", "compose", "-f", composeFile, "up", "-d", "--remove-orphans"],
      { timeoutMs: 120_000 }
    );

    // Check captured legacy container removal even when `up` fails partially:
    // Compose removes orphans before starting/recreating other services, so a
    // downstream failure must not discard verified removal evidence. Record
    // the timestamp immediately AFTER removal is verified so slow Compose
    // runs or intervening restarts never prematurely satisfy the clear rule.
    if (preLegacy.ok && preLegacy.containerIds.length > 0) {
      const removedOwnedLegacy = await verifyLegacyTranslatorContainersRemoved(
        installDir,
        preLegacy.containerIds,
        d.execFn,
      );
      if (removedOwnedLegacy) {
        legacyRemovedAtIso = new Date(d.now()).toISOString();
        legacyConfirmPending = true;
        persistSnapshotState();
      }
    }

    if (!result.ok) {
      throw new Error(`docker compose up failed: ${result.stderr}`);
    }

    // Caddyfile is a single-file Docker bind mount. When we atomically replaced
    // an existing Caddyfile (or inherited a pending recreate from an interrupted
    // run), force-recreate caddy so it mounts the replacement inode. Fail the
    // deploy if recreation fails so caddy_recreate_pending stays persisted for retry.
    if (caddyRecreatePending) {
      if (state.services_enabled.includes("caddy")) {
        const caddyRecreate = await d.execFn(
          ["docker", "compose", "-f", composeFile, "up", "-d", "--force-recreate", "--no-deps", "caddy"],
          { timeoutMs: 60_000 },
        );
        if (!caddyRecreate.ok) {
          persistSnapshotState();
          throw new Error(`failed to recreate caddy after Caddyfile update: ${caddyRecreate.stderr}`);
        }
      }
      caddyRecreatePending = false;
      persistSnapshotState();
    }

    // If Bazarr+ config.yaml was written (either merged or recreated over a
    // missing/truncated file) or a previous run left bazarr_restart_pending set,
    // restart bazarr when a running container predates the write; if `up -d`
    // just created or recreated it after our write, avoid interrupting its
    // first boot with SIGTERM. Persist bazarr_restart_pending BEFORE restarting
    // so an interrupted/failed restart cannot be bypassed by `arrstack update`.
    if (bazarrRestartPending && !state.services_enabled.includes("bazarr")) {
      bazarrRestartPending = false;
      bazarrRestartExpectedAuthType = undefined;
      bazarrRestartExpectedSessionGen = undefined;
      persistSnapshotState();
    } else if (
      (bazarrConfigWritten || bazarrRestartPending) &&
      state.services_enabled.includes("bazarr")
    ) {
      const bazarrConfigPathForRestart = join(installDir, "config", "bazarr", "config", "config.yaml");
      const startedAtMs = await getBazarrContainerStartedAtMs(installDir, d.execFn);
      const startedAtKnown = startedAtMs !== null;
      const alreadyRestartedAfterWrite =
        bazarrConfigWritten &&
        startedAtMs !== null &&
        startedAtMs >= bazarrConfigWrittenAtMs;
      const preCheckYaml = bazarrConfigWritten
        ? readRegularFileNoFollow(installDir, bazarrConfigPathForRestart)
        : null;
      const credentialsStillMatch =
        !bazarrConfigWritten ||
        (preCheckYaml !== null &&
          bazarrConfigMatchesPasswordHash(
            preCheckYaml,
            bazarrHash,
            writtenBazarrAuthType,
            state.admin.username,
          ) &&
          bazarrConfigMeetsExpectedSessionGen(preCheckYaml, bazarrRestartExpectedSessionGen));
      let preCheckGenPromoted = false;
      if (credentialsStillMatch && preCheckYaml !== null) {
        const promotedPreCheckGen = accumulateBazarrSessionGenFromYaml(
          bazarrSessionGen,
          preCheckYaml,
        );
        if (promotedPreCheckGen > bazarrSessionGen) {
          bazarrSessionGen = promotedPreCheckGen;
          preCheckGenPromoted = true;
          if (writtenBazarrAuthType !== null) {
            bazarrRestartExpectedSessionGen = promotedPreCheckGen;
          }
        }
      }
      if (alreadyRestartedAfterWrite && credentialsStillMatch) {
        log.info("bazarr-restart", "bazarr started after config write; skipping redundant restart");
        if (bazarrRestartPending || preCheckGenPromoted) {
          bazarrRestartPending = false;
          bazarrRestartExpectedAuthType = undefined;
          bazarrRestartExpectedSessionGen = undefined;
          persistSnapshotState();
        }
      } else if (
        !credentialsStillMatch ||
        bazarrRestartPending ||
        startedAtKnown ||
        bazarrConfigMerged ||
        hadExistingBazarrDb
      ) {
        if (!bazarrRestartPending) {
          bazarrRestartPending = true;
          if (writtenBazarrAuthType !== undefined) {
            bazarrRestartExpectedAuthType = writtenBazarrAuthType;
          }
          if (writtenBazarrAuthType !== null && bazarrSessionGen > 0n) {
            bazarrRestartExpectedSessionGen = bazarrSessionGen;
          }
          persistSnapshotState();
        } else if (preCheckGenPromoted) {
          persistSnapshotState();
        }
        if (!startedAtKnown) {
          await waitBrieflyForBazarrPing(d.bazarrPingWaitMs);
        }
        // Guard against a background Bazarr+ settings flush overwriting our
        // Step 7 credentials during a slow pull/up window: reserve the next
        // session_generation durably, re-apply config.yaml immediately before
        // restart if credentials no longer match, and verify again after restart.
        if (bazarrConfigWritten && lastBazarrWriteOpts && lastBazarrMergeOpts) {
          const preRestartYaml = readRegularFileNoFollow(installDir, bazarrConfigPathForRestart);
          if (
            preRestartYaml === null ||
            !bazarrConfigMatchesPasswordHash(
              preRestartYaml,
              bazarrHash,
              writtenBazarrAuthType,
              state.admin.username,
            ) ||
            !bazarrConfigMeetsExpectedSessionGen(preRestartYaml, bazarrRestartExpectedSessionGen)
          ) {
            const preRestartDiskAuthType =
              preRestartYaml !== null ? readExistingBazarrAuthType(preRestartYaml) : undefined;
            // Never silently downgrade an enabled auth mode back to `null`, and
            // fail closed early if an invalid/unexpected auth.type appeared on
            // disk while pending restart expected `auth.type: null`.
            if (
              writtenBazarrAuthType === null &&
              preRestartYaml !== null &&
              !isEmptyBazarrYaml(preRestartYaml) &&
              preRestartDiskAuthType !== null
            ) {
              const modeLabel =
                preRestartDiskAuthType === undefined
                  ? "an invalid/missing value"
                  : JSON.stringify(preRestartDiskAuthType);
              const keepHint =
                preRestartDiskAuthType === "form" || preRestartDiskAuthType === "basic"
                  ? `To keep authentication enabled, update "bazarr_restart_expected_auth_type" to ${JSON.stringify(preRestartDiskAuthType)} in ${join(installDir, "state.json")}; otherwise `
                  : `Restore a valid auth.type in ${bazarrConfigPathForRestart}, or `;
              throw new Error(
                `Bazarr+ config.yaml auth.type changed to ${modeLabel} during deploy while pending restart expected auth.type: null. ` +
                  `${keepHint}disable authentication in the Bazarr+ UI (or stop the bazarr container before setting auth.type: null in ${bazarrConfigPathForRestart}) ` +
                  `and re-run: arrstack install --resume --install-dir ${shellQuote(installDir)}`,
              );
            }
            // Deliberately fold any higher on-disk generation even after
            // credential verification failed so the reapply advances strictly
            // past anything Bazarr+ may have already issued.
            bazarrSessionGen = accumulateBazarrSessionGenFromYaml(bazarrSessionGen, preRestartYaml);
            const reapplyEpoch = BigInt(Math.max(Math.floor(d.now() / 1000), 1));
            const reapplyGen =
              bazarrSessionGen + 1n > reapplyEpoch ? bazarrSessionGen + 1n : reapplyEpoch;
            const reapplyWillRecreate =
              preRestartYaml === null || isEmptyBazarrYaml(preRestartYaml);
            const effectiveReapplyGen =
              writtenBazarrAuthType !== null || reapplyWillRecreate ? reapplyGen : bazarrSessionGen;
            assertRepresentableSessionGeneration(
              effectiveReapplyGen,
              installDir,
              "reserved for restart recovery",
            );
            if (effectiveReapplyGen > bazarrSessionGen) {
              bazarrSessionGen = effectiveReapplyGen;
            }
            if (writtenBazarrAuthType !== null) {
              bazarrRestartExpectedSessionGen = effectiveReapplyGen;
            }
            persistSnapshotState();
            const reapplyRes = d.writeBazarrConfigFn(
              bazarrConfigPathForRestart,
              {
                ...lastBazarrWriteOpts,
                sessionGeneration: effectiveReapplyGen,
              },
              state.puid,
              state.pgid,
              {
                ...lastBazarrMergeOpts,
                ...(writtenBazarrAuthType === "form" || writtenBazarrAuthType === "basic"
                  ? { forceAuthType: writtenBazarrAuthType }
                  : {}),
              },
              installDir,
            );
            // Promote the validated generation emitted by the writer BEFORE
            // readback so a concurrent replacement between write and readback
            // cannot lower the durable high-water mark or restart threshold.
            let reapplyPromoted = false;
            if (
              reapplyRes.sessionGeneration !== undefined &&
              reapplyRes.sessionGeneration > bazarrSessionGen
            ) {
              bazarrSessionGen = reapplyRes.sessionGeneration;
              reapplyPromoted = true;
            }
            if (
              writtenBazarrAuthType !== null &&
              bazarrSessionGen > (bazarrRestartExpectedSessionGen ?? 0n)
            ) {
              bazarrRestartExpectedSessionGen = bazarrSessionGen;
              reapplyPromoted = true;
            }
            if (reapplyPromoted) {
              persistSnapshotState();
            }
            const reappliedYaml = readRegularFileNoFollow(installDir, bazarrConfigPathForRestart);
            const promotedReappliedGen = accumulateBazarrSessionGenFromYaml(
              bazarrSessionGen,
              reappliedYaml,
            );
            if (promotedReappliedGen > bazarrSessionGen) {
              bazarrSessionGen = promotedReappliedGen;
              if (writtenBazarrAuthType !== null) {
                bazarrRestartExpectedSessionGen = promotedReappliedGen;
              }
              persistSnapshotState();
            }
            if (
              reappliedYaml === null ||
              !bazarrConfigMatchesPasswordHash(
                reappliedYaml,
                bazarrHash,
                writtenBazarrAuthType,
                state.admin.username,
              ) ||
              !bazarrConfigMeetsExpectedSessionGen(reappliedYaml, bazarrRestartExpectedSessionGen)
            ) {
              throw new Error(
                "Bazarr+ config.yaml credentials or session_generation could not be reapplied before restart; re-run install --resume to retry",
              );
            }
          } else {
            // Promote any higher verified on-disk generation observed right
            // before restart so a mid-restart flush rollback is rejected and
            // never loses the higher high-water mark.
            const promotedPreRestartGen = accumulateBazarrSessionGenFromYaml(
              bazarrSessionGen,
              preRestartYaml,
            );
            if (promotedPreRestartGen > bazarrSessionGen) {
              bazarrSessionGen = promotedPreRestartGen;
              if (writtenBazarrAuthType !== null) {
                bazarrRestartExpectedSessionGen = promotedPreRestartGen;
              }
              persistSnapshotState();
            }
          }
        }
        const restart = await d.execFn(
          ["docker", "compose", "-f", composeFile, "restart", "bazarr"],
          { timeoutMs: 60_000 },
        );
        if (!restart.ok) {
          throw new Error(`failed to restart bazarr after config write: ${restart.stderr}`);
        }
        if (bazarrConfigWritten) {
          const postRestartYaml = readRegularFileNoFollow(installDir, bazarrConfigPathForRestart);
          if (
            postRestartYaml === null ||
            !bazarrConfigMatchesPasswordHash(
              postRestartYaml,
              bazarrHash,
              writtenBazarrAuthType,
              state.admin.username,
            ) ||
            !bazarrConfigMeetsExpectedSessionGen(postRestartYaml, bazarrRestartExpectedSessionGen)
          ) {
            throw new Error(
              "Bazarr+ config.yaml credentials were overwritten during restart; re-run install --resume to retry",
            );
          }
          bazarrSessionGen = accumulateBazarrSessionGenFromYaml(
            bazarrSessionGen,
            postRestartYaml,
          );
        }
        bazarrRestartPending = false;
        bazarrRestartExpectedAuthType = undefined;
        bazarrRestartExpectedSessionGen = undefined;
        persistSnapshotState();
      }
    }

    // When Docker OCI managed containers are disabled, remove any containers
    // and networks previously created by this Bazarr+ instance (e.g. Whisper
    // GPU containers holding VRAM) since Bazarr+ can no longer reach Docker.
    if (!state.bazarr_managed_containers) {
      const ociRes = await cleanupBazarrManagedOci(installDir, {
        execFn: d.execFn,
        log: (m) => log.info("bazarr-oci-cleanup", m),
      });
      if (ociRes.incomplete) {
        log.warn(
          "bazarr-oci-cleanup",
          `managed OCI cleanup was incomplete (${ociRes.errors.join("; ")})`,
        );
      }
    }
  });

  // Step 11: Health gate
  await runStep("Wait for services", onStep, log, async () => {
    const healthChecks = services.filter(
      (svc) => svc.health && svc.health.type === "http"
    );
    for (const svc of healthChecks) {
      const health = svc.health!;
      await d.waitForHealthFn(svc.id, health.port, health.path ?? "/", 180_000, installDir);
    }
  });

  // Step 12: Integration wiring (Phase 9)
  const has = (id: string) => state.services_enabled.includes(id);

  const extraMediaPaths = (kind: "movies" | "tv") =>
    state.extra_paths.map((_, i) => `/data/extra-${i}/${kind === "tv" ? "tv" : "movies"}`);

  // Step 12a: Jellyfin setup (must be first, Jellyseerr depends on it)
  if (has("jellyfin")) {
    await runStep("Setting up Jellyfin admin and libraries", onStep, log, async () => {
      const libs = [
        { name: "Movies", type: "movies", paths: ["/data/media/movies", ...extraMediaPaths("movies")] },
        { name: "TV Shows", type: "tvshows", paths: ["/data/media/tv", ...extraMediaPaths("tv")] },
        { name: "Music", type: "music", paths: ["/data/media/music"] },
      ];
      await setupJellyfin(state.admin.username, adminPassword, libs);
    });
  }

  // Step 12b: Jellyseerr (depends on Jellyfin). The /auth/jellyfin bootstrap
  // also persists the Jellyfin connection to Jellyseerr's settings.
  if (has("jellyseerr")) {
    await runStep("Linking Jellyseerr to Jellyfin", onStep, log, async () => {
      await linkJellyseerr(state.admin.username, adminPassword);
    });
  }

  // Step 12b3: Jellyseerr to Sonarr/Radarr (run AFTER the arr apps are wired
  // so the activeProfileId=1 and activeDirectory exist on the arr side).
  // Moved to run after Sonarr/Radarr configuration below.

  // Step 12b2: Bazarr languages + default profile. Only schema/payload read
  // validation errors are non-fatal (protecting existing settings with zero
  // POSTs); authentication, readiness, network, and POST failures still fail
  // the install loudly.
  if (has("bazarr")) {
    await runStep("Configuring Bazarr languages and profile", onStep, log, async () => {
      try {
        await configureBazarrLanguages({
          apiKey: apiKeys["bazarr"] ?? "",
          languages: state.subtitle_languages,
        });
      } catch (err) {
        if (err instanceof BazarrSettingsReadValidationError) {
          log.warn(
            "bazarr-languages",
            `skipped language/profile update (existing settings untouched): ${err.message}`,
          );
          return;
        }
        throw err;
      }
    });

    await runStep("Confirming Bazarr legacy translator migration", onStep, log, async () => {
      if (legacyConfirmPending && apiKeys["bazarr"]) {
        // If pending state lacked a removal timestamp, stamp a conservative
        // observation timestamp so clearing on "none" never fails open.
        if (!isValidIsoTimestamp(legacyRemovedAtIso)) {
          legacyRemovedAtIso = new Date(d.now()).toISOString();
          persistSnapshotState();
        }
        try {
          const confirmRes = await confirmLegacyTranslatorStopped({
            apiKey: apiKeys["bazarr"],
            pollTimeoutMs: d.legacyConfirmTimeoutMs,
            pollIntervalMs: d.legacyConfirmIntervalMs,
            log: (m) => log.info("bazarr-migration", m),
          });
          const shouldClear =
            confirmRes === "confirmed" ||
            (confirmRes === "none" &&
              (await canClearLegacyConfirmOnNone(
                installDir,
                legacyRemovedAtIso,
                d.now(),
                d.execFn,
              )));
          if (shouldClear) {
            legacyConfirmPending = false;
            legacyRemovedAtIso = undefined;
            persistSnapshotState();
          }
        } catch (err) {
          log.warn("bazarr-migration", `legacy translator confirm skipped: ${(err as Error).message}`);
        }
      } else if (apiKeys["bazarr"]) {
        try {
          const notice = await findLegacyTranslatorNotice("http://localhost:6767", apiKeys["bazarr"]);
          if (notice) {
            log.warn(
              "bazarr-migration",
              "Bazarr+ reports a legacy translator pause notice (sidecar not managed by this arrstack compose); confirm in the Bazarr+ UI once stopped",
            );
          }
        } catch {
          // Non-blocking diagnostic check.
        }
      }
    });
  }

  // Step 12b2b: Install + enable the default subtitle providers via the Bazarr+
  // Subtitle Hub. On reconfigure/resume of an existing install, use "update"
  // mode so user-disabled and user-removed providers are preserved.
  if (has("bazarr")) {
    const hubMode =
      Boolean(effectiveState.install_completed_at) ||
      isLegacyPreHistoryBazarr() ||
      (bazarrProvidersProvisioned !== undefined && bazarrProvidersProvisioned.length > 0)
        ? "update"
        : "install";
    // Step 8b already initialized bazarrProvidersProvisioned to [] for any
    // brand-new or unbooted Bazarr, leaving it undefined only for pre-history
    // upgrades or recovery over an existing Bazarr+ database.
    const previouslyProvisioned = bazarrProvidersProvisioned;
    await runStep("Installing Bazarr subtitle providers (Provider Hub)", onStep, log, async () => {
      let hubCompleted = false;
      try {
        const hubRes = await configureBazarrProviderHub({
          apiKey: apiKeys["bazarr"] ?? "",
          mode: hubMode,
          previouslyProvisioned,
          pendingJobs: bazarrProvidersPendingJobs,
          onProgress: (progress) => {
            bazarrProvidersProvisioned = progress.provisioned;
            bazarrProvidersPendingJobs = progress.pendingJobs;
            try {
              persistSnapshotState();
            } catch (writeErr) {
              log.warn("state-write", `could not persist Hub progress: ${(writeErr as Error).message}`);
            }
          },
          username: effectiveState.admin.username,
          password: adminPassword,
          log: (m) => log.info("provider-hub", m),
        });
        bazarrProvidersProvisioned = hubRes.provisioned;
        bazarrProvidersPendingJobs = hubRes.pendingJobs;
        hubCompleted = true;
      } catch (err) {
        log.warn("provider-hub", `skipped: ${(err as Error).message}`);
      }
      if (hubCompleted) {
        try {
          persistSnapshotState();
        } catch (writeErr) {
          log.warn("state-write", `could not persist Hub state: ${(writeErr as Error).message}`);
        }
      }
    });
  }

  // Step 12c: qBittorrent categories + settings
  if (has("qbittorrent")) {
    await runStep("Configuring qBittorrent categories and settings", onStep, log, async () => {
      await configureQbit(state.admin.username, adminPassword);
    });
  }

  // Step 12c2: Seed admin credentials on each arr app. Sonarr/Radarr/Prowlarr
  // store users in SQLite, so the config.xml preset alone doesn't pre-create
  // an account. PUT /api/v{N}/config/host with username/password does.
  for (const { id, port, apiVersion } of ARR_AUTH_TARGETS) {
    if (!has(id)) continue;
    await runStep(`Seeding ${id} admin credentials`, onStep, log, async () => {
      await seedArrAdmin({
        apiKey: apiKeys[id] ?? "",
        username: state.admin.username,
        password: adminPassword,
        baseUrl: `http://localhost:${port}`,
        apiVersion,
      });
    });
  }

  // Step 12d: Prowlarr wiring
  // Order matters: apps FIRST, then indexers. Prowlarr auto-pushes an indexer
  // to every registered app at creation time; doing the reverse means the
  // indexer-push fires against zero apps and ApplicationIndexerSync does not
  // re-push existing indexers. FlareSolverr must also be wired before
  // indexers so Cloudflare-gated trackers can actually be probed.
  if (has("prowlarr")) {
    // Register Sonarr/Radarr first so subsequent indexer creations auto-push.
    await runStep("Registering Sonarr and Radarr in Prowlarr", onStep, log, async () => {
      await registerProwlarrApps(apiKeys.prowlarr, apiKeys.sonarr ?? "", apiKeys.radarr ?? "");
    });

    // Wire FlareSolverr so CF-gated trackers can be probed. The tag id
    // returned here is stamped into every indexer we add next — the tag
    // must be on the indexer at CREATE time or Prowlarr's first test fires
    // without the proxy, fails to CloudFlare, and sticks the indexer into
    // a cooldown that a later PUT cannot clear.
    let flaresolverrTagId: number | undefined;
    if (has("flaresolverr")) {
      await runStep("Wiring FlareSolverr into Prowlarr", onStep, log, async () => {
        flaresolverrTagId = await configureProwlarrFlaresolverr({ apiKey: apiKeys.prowlarr });
        // Tag any indexers left over from a previous install as well —
        // they can't retroactively shed the cooldown but they'll use the
        // proxy on next scheduled refresh.
        if (flaresolverrTagId !== undefined) {
          await tagExistingProwlarrIndexers(apiKeys.prowlarr, flaresolverrTagId);
        }
      });
    }

    // Now add indexers — each one is born with the FlareSolverr tag so the
    // first test already routes through the proxy, and auto-push to the
    // arr apps fires on creation.
    await runStep("Adding Prowlarr public indexers", onStep, log, async () => {
      await addProwlarrIndexers(apiKeys.prowlarr, flaresolverrTagId);
    });

    // Safety net: re-PUT every indexer so any that were present before apps
    // existed (e.g. from a failed previous install) also get pushed.
    await runStep("Re-syncing Prowlarr indexers to apps", onStep, log, async () => {
      await repushProwlarrIndexersToApps(apiKeys.prowlarr);
    });
  }

  // Step 12f: Sonarr root folders + download client
  if (has("sonarr")) {
    await runStep("Configuring Sonarr root folders and download client", onStep, log, async () => {
      await configureArr("sonarr", apiKeys.sonarr, {
        rootFolder: "/data/media/tv",
        extraFolders: state.extra_paths.map((_, i) => `/data/extra-${i}/tv`),
        qbitUser: state.admin.username,
        qbitPass: adminPassword,
        category: "tv",
        qbitHost: effectiveVpn.enabled ? "gluetun" : "qbittorrent",
      });
    });
  }

  // Step 12g: Radarr root folders + download client
  if (has("radarr")) {
    await runStep("Configuring Radarr root folders and download client", onStep, log, async () => {
      await configureArr("radarr", apiKeys.radarr, {
        rootFolder: "/data/media/movies",
        extraFolders: state.extra_paths.map((_, i) => `/data/extra-${i}/movies`),
        qbitUser: state.admin.username,
        qbitPass: adminPassword,
        category: "movies",
        qbitHost: effectiveVpn.enabled ? "gluetun" : "qbittorrent",
      });
    });
  }

  // Step 12g2: Jellyseerr -> Sonarr + Radarr (after arrs have root folders &
  // quality profiles that Jellyseerr references with activeProfileId:1).
  if (has("jellyseerr") && (has("sonarr") || has("radarr"))) {
    await runStep("Linking Jellyseerr to Sonarr and Radarr", onStep, log, async () => {
      await linkJellyseerrToArrs({
        adminUser: state.admin.username,
        adminPass: adminPassword,
        sonarrApiKey: apiKeys.sonarr ?? "",
        radarrApiKey: apiKeys.radarr ?? "",
      });
    });
  }

  // Step 12g3: Trailarr login + Sonarr/Radarr connections. Runs after arrs
  // are fully configured so connection tests pass on the first try.
  if (has("trailarr") && (has("sonarr") || has("radarr"))) {
    await runStep("Linking Trailarr to Sonarr and Radarr", onStep, log, async () => {
      await configureTrailarr({
        installDir: state.install_dir,
        adminUser: state.admin.username,
        adminPass: adminPassword,
        sonarrApiKey: apiKeys.sonarr ?? "",
        radarrApiKey: apiKeys.radarr ?? "",
      });
    });
  }

  // Step 12h: Recyclarr TRaSH profiles
  if (has("recyclarr")) {
    await runStep("Applying TRaSH quality profiles via Recyclarr", onStep, log, async () => {
      await runRecyclarrSync(state.install_dir);
    });
  }

  // Step 13: Generate FIRST-RUN.md (atomic no-follow write so symlinks are never followed)
  await runStep("Write FIRST-RUN.md", onStep, log, async () => {
    const content = renderFirstRun({
      services,
      hostIp,
      adminUsername: state.admin.username,
      localDns: state.local_dns,
      dnsmasqInstalled: has("dnsmasq"),
    });
    atomicWriteFileExclusive(join(installDir, "FIRST-RUN.md"), content, {
      mode: 0o644,
      uid: state.puid,
      gid: state.pgid,
      rootDir: installDir,
    });
  });

  // Step 14: Write admin.txt (atomic no-follow write, mode 600)
  await runStep("Write admin.txt", onStep, log, async () => {
    writeAdminCredentials(installDir, state.admin.username, adminPassword, undefined, {
      uid: state.puid,
      gid: state.pgid,
    });
  });

  // Step 15: Write final state
  await runStep("Write state", onStep, log, async () => {
    const {
      bazarr_legacy_translator_confirm_pending: _prevPending,
      bazarr_legacy_translator_removed_at: _prevRemovedAt,
      bazarr_providers_pending_jobs: _prevJobs,
      install_in_progress: _prevInProg,
      caddy_recreate_pending: _prevCaddyPending,
      bazarr_restart_pending: _prevBazarrRestartPending,
      bazarr_restart_expected_auth_type: _prevBazarrRestartAuthType,
      bazarr_restart_expected_session_generation: _prevBazarrRestartGen,
      bazarr_session_generation: _prevBazarrSessionGen,
      ...baseState
    } = effectiveState;
    const hasPendingJobs = Object.keys(bazarrProvidersPendingJobs).length > 0;
    const completedAt = new Date(d.now()).toISOString();
    const finalState: State = {
      ...baseState,
      ...(caddyRecreatePending ? { caddy_recreate_pending: true } : {}),
      ...(bazarrRestartPending ? { bazarr_restart_pending: true } : {}),
      ...(bazarrRestartPending && bazarrRestartExpectedAuthType !== undefined
        ? { bazarr_restart_expected_auth_type: bazarrRestartExpectedAuthType }
        : {}),
      ...(bazarrRestartPending && bazarrRestartExpectedSessionGen !== undefined
        ? {
            bazarr_restart_expected_session_generation: serializeSessionGen(
              bazarrRestartExpectedSessionGen,
            ),
          }
        : {}),
      ...(bazarrSessionGen > 0n
        ? { bazarr_session_generation: serializeSessionGen(bazarrSessionGen) }
        : {}),
      ...(legacyConfirmPending ? { bazarr_legacy_translator_confirm_pending: true } : {}),
      ...(legacyConfirmPending && legacyRemovedAtIso
        ? { bazarr_legacy_translator_removed_at: legacyRemovedAtIso }
        : {}),
      ...(bazarrProvidersProvisioned !== undefined
        ? { bazarr_providers_provisioned: bazarrProvidersProvisioned }
        : {}),
      ...(hasPendingJobs ? { bazarr_providers_pending_jobs: bazarrProvidersPendingJobs } : {}),
      api_keys: apiKeys,
      secrets,
      install_started_at: installStartedAt,
      install_completed_at: completedAt,
      install_in_progress: false,
      last_updated_at: completedAt,
    };
    writeState(installDir, finalState);
  });

  // Build result URLs to match what's actually reachable for the chosen mode.
  // - duckdns/cloudflare: services bind to 127.0.0.1, only Caddy is public;
  //   access goes through https://{svc}.{domain}, so hostIp:port is unreachable
  //   from outside the host and advertising it confuses the user.
  // - LAN + local DNS: Caddy serves http://{svc}.{tld} via the hostname
  //   vhost; services still bind to 0.0.0.0 so hostIp:port also works, but
  //   the vhost is the canonical URL the user just opted into.
  // - LAN without local DNS: direct hostIp:port is the only route.
  // Caddy itself is the router in hostname/remote modes, so listing it as a
  // destination adds noise with no browser endpoint (the previous build
  // emitted "http://{ip}:443" which wasn't valid anywhere).
  const mode = state.remote_access.mode;
  const domain = state.remote_access.domain;
  const localDnsEnabled = state.local_dns.enabled;
  const localDnsTld = state.local_dns.tld;

  const urls: InstallResult["urls"] = services
    .filter((svc) => svc.adminPort !== undefined)
    .filter((svc) => !((mode !== "none" || localDnsEnabled) && svc.id === "caddy"))
    .map((svc) => {
      const direct = `http://${hostIp}:${svc.adminPort}`;
      let url: string;
      if ((mode === "duckdns" || mode === "cloudflare") && domain) {
        url = `https://${svc.id}.${domain}`;
      } else if (localDnsEnabled && localDnsTld) {
        url = `http://${svc.id}.${localDnsTld}`;
      } else {
        url = direct;
      }
      // Show the LAN fallback whenever the canonical URL isn't already it.
      // Users without hairpin-NAT or without dnsmasq/hosts entries still
      // need something that works on the LAN.
      const localUrl = url === direct ? undefined : direct;
      return { name: svc.name, url, localUrl, description: svc.description };
    });

  const publicAccess =
    (mode === "duckdns" || mode === "cloudflare") && domain
      ? { mode, domain, hostIp }
      : undefined;

  return {
    urls,
    password: adminPassword,
    adminUser: state.admin.username,
    installDir,
    publicAccess,
  };
}
