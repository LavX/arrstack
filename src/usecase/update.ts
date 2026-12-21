import {
  existsSync,
  writeSync,
  closeSync,
  fsyncSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import {
  readStateOrExplain,
  writeState,
  readAdminCredentials,
  reconcileAdminUsername,
} from "../state/store.js";
import { reconcileServices } from "../state/reconcile.js";
import { exec } from "../lib/exec.js";
import {
  assertSafeSubpathNoSymlinks,
  atomicWriteFileExclusive,
  chmodRegularFileNoFollow,
  openRegularFileWriteNoFollow,
  readRegularFileNoFollow,
  UnsafePathError,
} from "../lib/fs.js";
import { shellQuote } from "../lib/shell.js";
import { getServicesByIds } from "../catalog/index.js";
import type { Service } from "../catalog/schema.js";
import type { PendingHubJob, State } from "../state/schema.js";
import { renderCaddyfile } from "../renderer/caddy.js";
import { renderCompose } from "../renderer/compose.js";
import {
  bazarrConfigMatchesAdminPassword,
  readExistingBazarrApiKey,
  readExistingBazarrAuthType,
  validateBazarrAuthConfig,
  validateExistingBazarrApiKeyForHttp,
} from "../renderer/bazarr-config.js";
import {
  accumulateBazarrSessionGen,
  accumulateBazarrSessionGenFromYaml,
  bazarrConfigMeetsExpectedSessionGen,
  parseOptionalSessionGenBigInt,
  parseSessionGenBigInt,
  serializeSessionGen,
} from "./bazarr-session-gen.js";
import { resolveVpnWireguardKey } from "../wiring/nordvpn.js";
import {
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
import {
  assertNoForeignProjectContainers,
  findMediaPurgeConflict,
  validateAbsoluteMediaPaths,
  validateInstallDirPath,
} from "./cleanup.js";
import { configureBazarrProviderHub } from "../wiring/bazarr-providerhub.js";
import {
  seedArrAdmin,
  ARR_AUTH_TARGETS,
  type ArrAuthOptions,
  type SeedArrAdminResult,
} from "../wiring/arr-auth.js";

export interface UpdateDeps {
  runStreaming: (argv: string[], onLine: (line: string) => void) => Promise<{ ok: boolean; code: number | null }>;
  captureImages: (composeFile: string) => Promise<Map<string, string>>;
  pruneImages: () => Promise<{ ok: boolean; message: string }>;
  checkHealth: (url: string, timeoutMs: number) => Promise<boolean>;
  seedArrAdmin: (opts: ArrAuthOptions) => Promise<SeedArrAdminResult>;
  execFn: ExecFn;
  legacyConfirmTimeoutMs: number;
  legacyConfirmIntervalMs: number;
  now: () => number;
  writeStateFn?: typeof writeState;
}

interface UpdateSummary {
  serviceId: string;
  before: string;
  after: string;
  changed: boolean;
}

function resolveExpectedRestartSessionGen(s: State): bigint | undefined {
  const explicit = parseOptionalSessionGenBigInt(s.bazarr_restart_expected_session_generation);
  const durable =
    s.bazarr_restart_expected_auth_type !== null
      ? parseOptionalSessionGenBigInt(s.bazarr_session_generation)
      : undefined;
  const max = accumulateBazarrSessionGen(0n, explicit, durable);
  return max > 0n ? max : undefined;
}

function enforcesRestartSessionGen(target: State): boolean {
  return (
    Boolean(target.bazarr_restart_pending) &&
    (target.bazarr_restart_expected_auth_type !== null ||
      resolveExpectedRestartSessionGen(target) !== undefined)
  );
}

function withPromotedBazarrSessionGen(
  target: State,
  gen: bigint,
): { state: State; changed: boolean } {
  if (gen <= 0n) return { state: target, changed: false };
  const serialized = serializeSessionGen(gen);
  const curDurable = parseSessionGenBigInt(target.bazarr_session_generation);
  const enforceExpected = enforcesRestartSessionGen(target);
  const curExpected = parseSessionGenBigInt(target.bazarr_restart_expected_session_generation);
  const needsDurable = gen > curDurable;
  const needsExpected = enforceExpected && gen > curExpected;
  if (!needsDurable && !needsExpected) {
    return { state: target, changed: false };
  }
  return {
    state: {
      ...target,
      ...(needsDurable ? { bazarr_session_generation: serialized } : {}),
      ...(needsExpected ? { bazarr_restart_expected_session_generation: serialized } : {}),
    },
    changed: true,
  };
}

export async function runUpdate(installDir: string, deps?: Partial<UpdateDeps>): Promise<void> {
  const composeFile = join(installDir, "docker-compose.yml");
  if (!existsSync(composeFile)) {
    throw new Error(`no arrstack install found at ${installDir}`);
  }

  const state = readStateOrExplain(installDir);
  if (!state) {
    throw new Error(`No state.json found in ${installDir}. Run 'arrstack install' first.`);
  }

  const d: UpdateDeps = {
    runStreaming: deps?.runStreaming ?? defaultRunStreaming,
    captureImages: deps?.captureImages ?? defaultCaptureImages,
    pruneImages: deps?.pruneImages ?? defaultPruneImages,
    checkHealth: deps?.checkHealth ?? defaultCheckHealth,
    seedArrAdmin: deps?.seedArrAdmin ?? seedArrAdmin,
    execFn: deps?.execFn ?? exec,
    legacyConfirmTimeoutMs: deps?.legacyConfirmTimeoutMs ?? 30_000,
    legacyConfirmIntervalMs: deps?.legacyConfirmIntervalMs ?? 2000,
    now: deps?.now ?? Date.now,
    writeStateFn: deps?.writeStateFn ?? writeState,
  };

  // Verify installDir, persisted media paths, and all installer-owned root files
  // (including update.log, .env, admin.txt, docker-compose.yml, Caddyfile) BEFORE
  // opening update.log or invoking any Docker/Compose command.
  const installDirErr = validateInstallDirPath(installDir);
  if (installDirErr) {
    throw new Error(`Invalid install directory: ${installDirErr}`);
  }
  const mediaPaths = [state.storage_root, ...(state.extra_paths ?? [])];
  const absMediaErr = validateAbsoluteMediaPaths(mediaPaths);
  if (absMediaErr) {
    throw new Error(`Invalid storage configuration: ${absMediaErr}`);
  }
  const mediaConflict = findMediaPurgeConflict(installDir, mediaPaths);
  if (mediaConflict) {
    throw new Error(`Invalid storage configuration: ${mediaConflict}`);
  }
  for (const rootFile of [
    "update.log",
    "state.json",
    "admin.txt",
    ".env",
    "docker-compose.yml",
    "Caddyfile",
  ]) {
    assertSafeSubpathNoSymlinks(installDir, join(installDir, rootFile), { allowMissing: true });
  }

  // Refuse to deploy an incomplete initial installation (e.g. interrupted
  // before Step 7 writes Bazarr+ authentication config and Step 8b writes
  // admin.txt), so `arrstack update` cannot start Bazarr+ unauthenticated.
  if (state.install_in_progress === true && !state.install_completed_at) {
    throw new Error(
      `Initial installation in ${installDir} did not complete. Finish setup before updating with: arrstack install --resume --install-dir ${shellQuote(installDir)}`,
    );
  }

  const logPath = join(installDir, "update.log");
  const fd = openRegularFileWriteNoFollow(installDir, logPath, {
    truncate: false,
    mode: 0o644,
    uid: state.puid,
    gid: state.pgid,
  });
  const writeLine = (line: string): void => {
    const stamped = `${new Date().toISOString()} ${line}\n`;
    writeSync(fd, stamped);
  };
  const logAndEcho = (line: string): void => {
    writeLine(line);
    console.log(line);
  };

  const totalStart = d.now();
  const phaseTimes: Record<string, number> = {};
  let summary: UpdateSummary[] = [];

  try {
    logAndEcho(`[update] starting update in ${installDir}`);

    const caddyfilePath = join(installDir, "Caddyfile");
    const bazarrConfigPath = join(installDir, "config", "bazarr", "config", "config.yaml");
    // Validate Bazarr's config path, authentication config, and capture any live
    // Bazarr API key (plaintext or Fernet-encrypted) BEFORE running any Docker or
    // Compose command. Abort deployment if Bazarr is enabled and its config path
    // traverses a symlink/non-regular file, is unreadable, is missing/empty, or
    // lacks an explicit valid `auth.type` ("form", "basic", or deliberate `null`),
    // because Bazarr+ defaults missing `auth.type` to None and exposes the API
    // key in the UI.
    const bazarrBackupHint =
      `Restore config.yaml from backup first (it holds secrets_encryption_key for database-stored credentials); ` +
      `only if no backup exists, run: arrstack install --resume --install-dir ${shellQuote(installDir)}`;
    const persistState = d.writeStateFn ?? writeState;
    let persistedState: State = state;
    const saveState = (next: State): void => {
      persistState(installDir, next);
      persistedState = next;
    };

    let preDeployBazarrApiKey: string | undefined;
    let observedBazarrSessionGen = accumulateBazarrSessionGen(
      0n,
      state.bazarr_session_generation,
      state.bazarr_restart_expected_session_generation,
    );
    if (state.services_enabled.includes("bazarr")) {
      let bazarrYaml: string | null = null;
      try {
        bazarrYaml = readRegularFileNoFollow(installDir, bazarrConfigPath);
      } catch (err: any) {
        if (err instanceof UnsafePathError) {
          throw err;
        }
        throw new Error(
          `Cannot read Bazarr configuration at ${bazarrConfigPath} (${err?.message ?? err}). ` +
            `Fix ownership to match PUID:PGID (for example: sudo chown ${state.puid}:${state.pgid} ${shellQuote(bazarrConfigPath)}) ` +
            `and run update as that user, or ${bazarrBackupHint.charAt(0).toLowerCase()}${bazarrBackupHint.slice(1)}`,
        );
      }
      if (bazarrYaml === null) {
        throw new Error(
          `Bazarr configuration is missing at ${bazarrConfigPath}. Starting Bazarr+ without config.yaml would leave authentication disabled. ${bazarrBackupHint}`,
        );
      }
      const authCheck = validateBazarrAuthConfig(bazarrYaml);
      if (!authCheck.ok) {
        throw new Error(
          `Bazarr configuration is incomplete or invalid at ${bazarrConfigPath} (${authCheck.reason}). Starting Bazarr+ without a valid auth.type would leave authentication disabled. ${bazarrBackupHint}`,
        );
      }
      // When a prior install left bazarr_restart_pending set, verify that
      // config.yaml matches admin.txt AND the persisted expected auth.type
      // BEFORE invoking Compose deployment so stale or disabled credentials
      // are never started by `docker compose up -d`.
      if (state.bazarr_restart_pending) {
        if (
          state.bazarr_restart_expected_auth_type === undefined &&
          readExistingBazarrAuthType(bazarrYaml) === null
        ) {
          throw new Error(
            `Bazarr+ config.yaml has auth.type: null while a legacy bazarr_restart_pending marker has no recorded expected auth mode. ` +
              `Set auth.type to "form" or "basic" in ${bazarrConfigPath} (to keep authentication enabled) or explicitly set ` +
              `"bazarr_restart_expected_auth_type": null in ${join(installDir, "state.json")}, then run: ` +
              `arrstack install --resume --install-dir ${shellQuote(installDir)}`,
          );
        }
        const preDeployAdminCreds = readAdminCredentials(installDir);
        const expectedPreDeployUser = preDeployAdminCreds
          ? reconcileAdminUsername(preDeployAdminCreds.username, state.admin.username)
          : undefined;
        const expectedPreDeployGen = resolveExpectedRestartSessionGen(state);
        if (
          !preDeployAdminCreds ||
          !bazarrConfigMatchesAdminPassword(
            bazarrYaml,
            preDeployAdminCreds.password,
            expectedPreDeployUser,
            state.bazarr_restart_expected_auth_type,
          ) ||
          !bazarrConfigMeetsExpectedSessionGen(bazarrYaml, expectedPreDeployGen)
        ) {
          throw new Error(
            `Bazarr+ config.yaml credentials or session_generation do not match pending recovery state while bazarr_restart_pending is set. Finish credential recovery with: arrstack install --resume --install-dir ${shellQuote(installDir)}`,
          );
        }
      }
      // Durably record any higher valid on-disk session_generation immediately
      // after auth verification (for both ordinary and pending-restart updates)
      // so a later API-key error, Compose failure, or Caddy recreate failure
      // never loses an observed generation high-water mark.
      observedBazarrSessionGen = accumulateBazarrSessionGenFromYaml(
        observedBazarrSessionGen,
        bazarrYaml,
      );
      const preDeployPromoted = withPromotedBazarrSessionGen(
        persistedState,
        observedBazarrSessionGen,
      );
      if (preDeployPromoted.changed) {
        saveState({
          ...preDeployPromoted.state,
          last_updated_at: new Date(d.now()).toISOString(),
        });
      }
      const apiKeyCheck = validateExistingBazarrApiKeyForHttp(bazarrYaml);
      if (!apiKeyCheck.ok) {
        throw new Error(
          `Bazarr+ auth.apikey in ${bazarrConfigPath} is invalid (${apiKeyCheck.reason}) and cannot be sent reliably in an X-API-KEY HTTP header. ` +
            `While Bazarr+ is stopped, replace auth.apikey in ${bazarrConfigPath} with a new 32-character hex value (for example: openssl rand -hex 16), then re-run.`,
        );
      }
      preDeployBazarrApiKey = readExistingBazarrApiKey(bazarrYaml);
    }

    const prevCompose = readRegularFileNoFollow(installDir, composeFile);
    const prevCaddy = readRegularFileNoFollow(installDir, caddyfilePath);
    const prevComposeExisted = prevCompose !== null;
    const prevCaddyExisted = prevCaddy !== null;

    const captureBeforeStart = d.now();
    logAndEcho("[update] capturing current image IDs");
    const before = await d.captureImages(composeFile);
    phaseTimes["capture-before"] = d.now() - captureBeforeStart;

    // Capture pre-deploy container ownership proof for ai-subtitle-translator
    // before `up -d --remove-orphans` removes it.
    const preLegacy = await captureOwnedLegacyTranslatorContainers(installDir, d.execFn);
    if (!preLegacy.ok) {
      logAndEcho(
        `[update]   warning: could not inspect legacy translator containers before deploy: ${preLegacy.error}`,
      );
    }

    let deployed = false;
    let caddyfileWritten = false;
    let upStartedAtMs = 0;
    let reconciled!: ReturnType<typeof reconcileServices>;
    try {
      const renderStart = d.now();
      logAndEcho("[update] rendering docker-compose.yml + Caddyfile from current templates");
      reconciled = await regenerateInstallerConfig(
        installDir,
        state,
        logAndEcho,
        d.execFn,
        () => {
          caddyfileWritten = true;
          // Persist caddy_recreate_pending BEFORE creating or replacing Caddyfile
          // so a crash during build/pull/up (or a previously deleted host Caddyfile
          // with Caddy still running) still force-recreates caddy on the next update.
          if (!persistedState.caddy_recreate_pending) {
            saveState({
              ...persistedState,
              caddy_recreate_pending: true,
              last_updated_at: new Date(d.now()).toISOString(),
            });
          }
        },
      );
      phaseTimes["render-config"] = d.now() - renderStart;

      // Tighten Bazarr config.yaml permissions if an older install left it world-readable,
      // refusing to follow any symlink in its path or final filename.
      chmodRegularFileNoFollow(installDir, bazarrConfigPath, 0o600);

      const buildStart = d.now();
      logAndEcho("[update] docker compose build");
      const build = await d.runStreaming(
        ["docker", "compose", "-f", composeFile, "build", "--pull"],
        (line) => {
          writeLine(line);
          process.stdout.write(`${line}\n`);
        }
      );
      phaseTimes["build"] = d.now() - buildStart;
      if (!build.ok) {
        throw new Error(`docker compose build failed (exit ${build.code})`);
      }

      const pullStart = d.now();
      logAndEcho("[update] docker compose pull --ignore-buildable");
      const pull = await d.runStreaming(
        ["docker", "compose", "-f", composeFile, "pull", "--ignore-buildable"],
        (line) => {
          writeLine(line);
          process.stdout.write(`${line}\n`);
        }
      );
      phaseTimes["pull"] = d.now() - pullStart;
      if (!pull.ok) {
        throw new Error(`docker compose pull failed (exit ${pull.code})`);
      }

      const upStart = d.now();
      upStartedAtMs = upStart;
      await assertNoForeignProjectContainers(installDir, d.execFn, "docker compose up");
      logAndEcho("[update] docker compose up -d --remove-orphans");
      const up = await d.runStreaming(
        ["docker", "compose", "-f", composeFile, "up", "-d", "--remove-orphans"],
        (line) => {
          writeLine(line);
          process.stdout.write(`${line}\n`);
        }
      );
      phaseTimes["up"] = d.now() - upStart;
      if (!up.ok) {
        // Even on partial `up` failure, Compose may have already removed the
        // owned ai-subtitle-translator orphan before another service failed.
        // Persist verified removal evidence onto persistedState (preserving any
        // caddy_recreate_pending marker) before rolling back compose/Caddyfile
        // so automatic confirmation is not lost. Stamp the timestamp
        // immediately AFTER verification succeeds.
        if (preLegacy.ok && preLegacy.containerIds.length > 0) {
          const removedBeforeFail = await verifyLegacyTranslatorContainersRemoved(
            installDir,
            preLegacy.containerIds,
            d.execFn,
          );
          if (removedBeforeFail) {
            saveState({
              ...persistedState,
              bazarr_legacy_translator_confirm_pending: true,
              bazarr_legacy_translator_removed_at: new Date(d.now()).toISOString(),
            });
          }
        }
        throw new Error(`docker compose up failed (exit ${up.code})`);
      }
      deployed = true;
    } catch (err) {
      if (!deployed) {
        if (prevComposeExisted && prevCompose !== null) {
          atomicWriteFileExclusive(composeFile, prevCompose, {
            mode: 0o600,
            uid: state.puid,
            gid: state.pgid,
            rootDir: installDir,
          });
        } else {
          try { rmSync(composeFile, { force: true }); } catch { /* ignore */ }
        }
        if (prevCaddyExisted && prevCaddy !== null) {
          const curCaddy = readRegularFileNoFollow(installDir, caddyfilePath);
          if (curCaddy !== prevCaddy) {
            // Persist caddy_recreate_pending BEFORE restoring prevCaddy (while
            // preserving any legacy translator removal fields on persistedState).
            if (!persistedState.caddy_recreate_pending) {
              saveState({
                ...persistedState,
                caddy_recreate_pending: true,
                last_updated_at: new Date(d.now()).toISOString(),
              });
            }
            atomicWriteFileExclusive(caddyfilePath, prevCaddy, {
              mode: 0o644,
              uid: state.puid,
              gid: state.pgid,
              rootDir: installDir,
            });
          }
        } else {
          try { rmSync(caddyfilePath, { force: true }); } catch { /* ignore */ }
        }
        logAndEcho("[update] restored previous docker-compose.yml and Caddyfile after failure");
      }
      throw err;
    }

    // Sync rotated Bazarr API key from config.yaml if readable. Prefer a
    // post-deploy value, falling back to the pre-deploy capture.
    let postDeployBazarrApiKey: string | undefined;
    try {
      const yaml = readRegularFileNoFollow(installDir, bazarrConfigPath);
      if (yaml !== null) {
        postDeployBazarrApiKey = readExistingBazarrApiKey(yaml);
        if (validateBazarrAuthConfig(yaml).ok) {
          if (!persistedState.bazarr_restart_pending) {
            observedBazarrSessionGen = accumulateBazarrSessionGenFromYaml(
              observedBazarrSessionGen,
              yaml,
            );
          } else {
            // Also verify and accumulate any higher generation written during
            // `compose up` BEFORE Caddy recreate or `docker inspect` so a later
            // flush back to an older threshold cannot clear pending state.
            const postUpAdminCreds = readAdminCredentials(installDir);
            const expectedPostUpUser = postUpAdminCreds
              ? reconcileAdminUsername(postUpAdminCreds.username, persistedState.admin.username)
              : undefined;
            const expectedPostUpGen = resolveExpectedRestartSessionGen(persistedState);
            if (
              postUpAdminCreds &&
              bazarrConfigMatchesAdminPassword(
                yaml,
                postUpAdminCreds.password,
                expectedPostUpUser,
                persistedState.bazarr_restart_expected_auth_type,
              ) &&
              bazarrConfigMeetsExpectedSessionGen(yaml, expectedPostUpGen)
            ) {
              observedBazarrSessionGen = accumulateBazarrSessionGenFromYaml(
                observedBazarrSessionGen,
                yaml,
              );
            }
          }
        }
      }
    } catch {
      // Already warned pre-deploy if unreadable or unsafe.
    }
    const liveBazarrApiKey = postDeployBazarrApiKey ?? preDeployBazarrApiKey;
    let activeState: State = {
      ...reconciled.state,
      ...(persistedState.caddy_recreate_pending ? { caddy_recreate_pending: true } : {}),
      ...(persistedState.bazarr_restart_pending ? { bazarr_restart_pending: true } : {}),
      ...(persistedState.bazarr_session_generation !== undefined
        ? { bazarr_session_generation: persistedState.bazarr_session_generation }
        : {}),
      ...(persistedState.bazarr_restart_pending &&
      persistedState.bazarr_restart_expected_session_generation !== undefined
        ? {
            bazarr_restart_expected_session_generation:
              persistedState.bazarr_restart_expected_session_generation,
          }
        : {}),
    };
    let stateNeedsWrite = reconciled.changed;
    const postDeployPromoted = withPromotedBazarrSessionGen(
      activeState,
      observedBazarrSessionGen,
    );
    if (postDeployPromoted.changed) {
      activeState = postDeployPromoted.state;
      stateNeedsWrite = true;
    }
    if (liveBazarrApiKey && liveBazarrApiKey !== activeState.api_keys["bazarr"]) {
      activeState = {
        ...activeState,
        api_keys: { ...activeState.api_keys, bazarr: liveBazarrApiKey },
      };
      stateNeedsWrite = true;
    }

    // Verify post-deploy that any legacy ai-subtitle-translator container
    // proven owned by this Compose project before `up` was actually removed.
    // Run this BEFORE Caddy recreation so a Caddy recreation failure still
    // persists the verified translator removal proof alongside caddy_recreate_pending.
    const removedOwnedLegacy =
      preLegacy.ok &&
      preLegacy.containerIds.length > 0 &&
      (await verifyLegacyTranslatorContainersRemoved(
        installDir,
        preLegacy.containerIds,
        d.execFn,
      ));
    let legacyConfirmPending =
      Boolean(activeState.bazarr_legacy_translator_confirm_pending) || removedOwnedLegacy;
    let legacyRemovedAtIso = removedOwnedLegacy
      ? new Date(d.now()).toISOString()
      : activeState.bazarr_legacy_translator_removed_at;
    // Never fail open on a persisted pending flag lacking a removal timestamp:
    // stamp a conservative observation time so the normal grace period applies.
    if (legacyConfirmPending && !isValidIsoTimestamp(legacyRemovedAtIso)) {
      legacyRemovedAtIso = new Date(d.now()).toISOString();
    }
    if (
      legacyConfirmPending &&
      (!activeState.bazarr_legacy_translator_confirm_pending ||
        activeState.bazarr_legacy_translator_removed_at !== legacyRemovedAtIso)
    ) {
      activeState = {
        ...activeState,
        bazarr_legacy_translator_confirm_pending: true,
        bazarr_legacy_translator_removed_at: legacyRemovedAtIso,
      };
      stateNeedsWrite = true;
    }

    // Caddyfile is a single-file Docker bind mount. Whenever Caddyfile was
    // written (created over a deleted host file or atomically replaced with a
    // new inode) or a previous run left caddy_recreate_pending set, recreate
    // caddy so any running container mounts the current inode.
    // Persist activeState (including reconciled services, rotated Bazarr API
    // key, verified legacy translator removal, and caddy_recreate_pending)
    // IMMEDIATELY BEFORE invoking caddy recreation so an interruption or
    // thrown error from execFn can never lose verified removal evidence.
    const needsCaddyRecreate = Boolean(caddyfileWritten || persistedState.caddy_recreate_pending);
    if (needsCaddyRecreate && activeState.services_enabled.includes("caddy")) {
      if (stateNeedsWrite || !persistedState.caddy_recreate_pending) {
        activeState = {
          ...activeState,
          caddy_recreate_pending: true,
        };
        saveState({
          ...activeState,
          last_updated_at: new Date(d.now()).toISOString(),
        });
        stateNeedsWrite = false;
      }
      const caddyRecreate = await d.execFn(
        ["docker", "compose", "-f", composeFile, "up", "-d", "--force-recreate", "--no-deps", "caddy"],
        { timeoutMs: 60_000 },
      );
      if (!caddyRecreate.ok) {
        throw new Error(
          `failed to recreate caddy after Caddyfile update: ${caddyRecreate.stderr}`,
        );
      }
      if (activeState.caddy_recreate_pending) {
        const { caddy_recreate_pending: _clearedCaddyPending, ...rest } = activeState;
        activeState = rest;
        stateNeedsWrite = true;
      }
    } else if (activeState.caddy_recreate_pending) {
      const { caddy_recreate_pending: _clearedCaddyPending, ...rest } = activeState;
      activeState = rest;
      stateNeedsWrite = true;
    }

    // If a previous install/reconfigure rewrote Bazarr's config.yaml and failed
    // before restarting Bazarr+, verify that config.yaml still matches admin.txt
    // BEFORE satisfying or clearing bazarr_restart_pending (otherwise require
    // `arrstack install --resume` so stale credentials are never accepted).
    // Skip the restart (and still clear the marker) only when `up -d` recreated
    // Bazarr+ after `upStartedAtMs` AND credentials verified cleanly.
    if (activeState.bazarr_restart_pending) {
      observedBazarrSessionGen = accumulateBazarrSessionGen(
        observedBazarrSessionGen,
        activeState.bazarr_session_generation,
        activeState.bazarr_restart_expected_session_generation,
      );
      const persistObservedBazarrSessionGen = (): void => {
        const promoted = withPromotedBazarrSessionGen(activeState, observedBazarrSessionGen);
        if (promoted.changed) {
          activeState = promoted.state;
          saveState({
            ...activeState,
            last_updated_at: new Date(d.now()).toISOString(),
          });
        }
      };
      if (activeState.services_enabled.includes("bazarr")) {
        if (stateNeedsWrite) {
          saveState({
            ...activeState,
            last_updated_at: new Date(d.now()).toISOString(),
          });
          stateNeedsWrite = false;
        }
        const adminCreds = readAdminCredentials(installDir);
        const expectedAdminUser = adminCreds
          ? reconcileAdminUsername(adminCreds.username, activeState.admin.username)
          : undefined;
        const baseExpectedGen = resolveExpectedRestartSessionGen(activeState);
        const enforceGenerationMonotonicity = enforcesRestartSessionGen(activeState);
        let expectedPostDeployGen = baseExpectedGen;
        if (
          enforceGenerationMonotonicity &&
          observedBazarrSessionGen > (expectedPostDeployGen ?? 0n)
        ) {
          expectedPostDeployGen = observedBazarrSessionGen;
        }
        // Inspect container start time BEFORE reading and verifying config.yaml
        // so the already-recreated branch never clears pending state based on a
        // stale read captured prior to `docker inspect`.
        const bazarrStartedAtMs = await getBazarrContainerStartedAtMs(installDir, d.execFn);
        const recreatedDuringUp =
          bazarrStartedAtMs !== null && bazarrStartedAtMs >= upStartedAtMs;
        const currentBazarrYaml = readRegularFileNoFollow(installDir, bazarrConfigPath);
        if (
          !adminCreds ||
          currentBazarrYaml === null ||
          !bazarrConfigMatchesAdminPassword(
            currentBazarrYaml,
            adminCreds.password,
            expectedAdminUser,
            activeState.bazarr_restart_expected_auth_type,
          ) ||
          !bazarrConfigMeetsExpectedSessionGen(currentBazarrYaml, expectedPostDeployGen)
        ) {
          persistObservedBazarrSessionGen();
          throw new Error(
            `Bazarr+ config.yaml credentials or session_generation do not match pending recovery state while bazarr_restart_pending is set. Finish credential recovery with: arrstack install --resume --install-dir ${shellQuote(installDir)}`,
          );
        }
        observedBazarrSessionGen = accumulateBazarrSessionGenFromYaml(
          observedBazarrSessionGen,
          currentBazarrYaml,
        );
        if (
          enforceGenerationMonotonicity &&
          observedBazarrSessionGen > (expectedPostDeployGen ?? 0n)
        ) {
          expectedPostDeployGen = observedBazarrSessionGen;
        }
        if (recreatedDuringUp) {
          logAndEcho(
            "[update]   bazarr container started during update; clearing pending restart without redundant restart",
          );
        } else {
          // Durably persist any higher observed generation AND restart threshold
          // BEFORE restarting Bazarr+ so a mid-restart flush rollback never loses
          // the high-water mark and a retry aborts pre-deploy.
          persistObservedBazarrSessionGen();
          const bazarrRestart = await d.execFn(
            ["docker", "compose", "-f", composeFile, "restart", "bazarr"],
            { timeoutMs: 60_000 },
          );
          if (!bazarrRestart.ok) {
            throw new Error(
              `failed to restart bazarr for pending config update: ${bazarrRestart.stderr}`,
            );
          }
          const postRestartBazarrYaml = readRegularFileNoFollow(installDir, bazarrConfigPath);
          if (
            postRestartBazarrYaml === null ||
            !bazarrConfigMatchesAdminPassword(
              postRestartBazarrYaml,
              adminCreds.password,
              expectedAdminUser,
              activeState.bazarr_restart_expected_auth_type,
            ) ||
            !bazarrConfigMeetsExpectedSessionGen(postRestartBazarrYaml, expectedPostDeployGen)
          ) {
            throw new Error(
              `Bazarr+ config.yaml credentials or session_generation were overwritten during restart. Finish credential recovery with: arrstack install --resume --install-dir ${shellQuote(installDir)}`,
            );
          }
          observedBazarrSessionGen = accumulateBazarrSessionGenFromYaml(
            observedBazarrSessionGen,
            postRestartBazarrYaml,
          );
        }
      }
      // Preserve the durable high-water mark across every verified config read
      // before clearing the pending restart generation marker so a later
      // rollback + `install --resume` never regresses below an observed generation.
      const {
        bazarr_restart_pending: _clearedBazarrRestart,
        bazarr_restart_expected_auth_type: _clearedBazarrRestartAuthType,
        bazarr_restart_expected_session_generation: _clearedBazarrRestartGen,
        ...rest
      } = activeState;
      activeState =
        observedBazarrSessionGen > 0n
          ? { ...rest, bazarr_session_generation: serializeSessionGen(observedBazarrSessionGen) }
          : rest;
      stateNeedsWrite = true;
    }

    // Commit reconciled state ONLY after compose deployment succeeded so a
    // failed render/build/pull/up never leaves state.json claiming a migration landed.
    if (stateNeedsWrite) {
      saveState({
        ...activeState,
        last_updated_at: new Date(d.now()).toISOString(),
      });
    }

    // When Docker OCI is disabled (including on-to-off transitions), remove
    // any managed containers and networks created by this Bazarr+ instance so
    // they do not keep holding VRAM after the proxy is removed.
    if (!activeState.bazarr_managed_containers) {
      const ociRes = await cleanupBazarrManagedOci(installDir, {
        execFn: d.execFn,
        log: (m) => logAndEcho(`[update]   ${m}`),
      });
      if (ociRes.incomplete) {
        logAndEcho(
          `[update]   warning: managed OCI cleanup was incomplete (${ociRes.errors.join("; ")})`,
        );
      }
    }

    const healthStart = d.now();
    const services = getServicesByIds(activeState.services_enabled);
    await runHealthChecks(services, d.checkHealth, logAndEcho);
    phaseTimes["health"] = d.now() - healthStart;

    // Recovery: an install that failed before the wiring steps (image pull
    // error, health gate timeout) leaves the arr containers running but with no
    // admin user, so the password in admin.txt cannot log in. Seed any arr that
    // has no user yet. Best-effort: never fail an update over this.
    const seedStart = d.now();
    await reseedArrAdmins(installDir, activeState, d.seedArrAdmin, logAndEcho);
    phaseTimes["seed-arr-admins"] = d.now() - seedStart;

    // Provider Hub & 2.8 migration: reconcile default subtitle providers in
    // "update" mode (preserving user-removed and user-disabled providers).
    // Only auto-confirm the legacy translator stop notice when this compose
    // project actually managed and removed ai-subtitle-translator.
    if (activeState.services_enabled.includes("bazarr")) {
      logAndEcho("[update] Provider Hub: ensuring default subtitle providers");
      const creds = readAdminCredentials(installDir);
      const bazarrApiKey = activeState.api_keys["bazarr"] ?? "";
      const persistHubState = (
        provisioned: string[],
        pendingJobs: Record<string, PendingHubJob>,
      ): void => {
        const prevList = activeState.bazarr_providers_provisioned ?? [];
        const prevJobs = activeState.bazarr_providers_pending_jobs ?? {};
        const listChanged =
          activeState.bazarr_providers_provisioned === undefined ||
          provisioned.length !== prevList.length ||
          provisioned.some((id, i) => prevList[i] !== id);
        const jobsChanged = JSON.stringify(pendingJobs) !== JSON.stringify(prevJobs);
        if (!listChanged && !jobsChanged) return;
        const { bazarr_providers_pending_jobs: _oldJobs, ...rest } = activeState;
        const candidate: State = {
          ...rest,
          bazarr_providers_provisioned: provisioned,
          ...(Object.keys(pendingJobs).length > 0
            ? { bazarr_providers_pending_jobs: pendingJobs }
            : {}),
        };
        try {
          saveState({
            ...candidate,
            last_updated_at: new Date(d.now()).toISOString(),
          });
          // Only advance activeState AFTER disk persistence succeeds so a
          // transient write failure is retried on the final persistHubState call.
          activeState = candidate;
        } catch (writeErr) {
          logAndEcho(
            `[update]   warning: could not persist Provider Hub state (${(writeErr as Error).message})`,
          );
        }
      };

      try {
        const hubRes = await configureBazarrProviderHub({
          apiKey: bazarrApiKey,
          mode: "update",
          previouslyProvisioned: activeState.bazarr_providers_provisioned,
          pendingJobs: activeState.bazarr_providers_pending_jobs,
          onProgress: (p) => persistHubState(p.provisioned, p.pendingJobs),
          username: creds
            ? reconcileAdminUsername(creds.username, activeState.admin.username)
            : activeState.admin.username,
          password: creds?.password,
          log: (m) => logAndEcho(`[update]   ${m}`),
        });
        persistHubState(hubRes.provisioned, hubRes.pendingJobs);
      } catch (err) {
        logAndEcho(`[update]   Provider Hub wiring skipped: ${(err as Error).message}`);
      }
      if (bazarrApiKey && legacyConfirmPending) {
        try {
          const confirmRes = await confirmLegacyTranslatorStopped({
            apiKey: bazarrApiKey,
            pollTimeoutMs: d.legacyConfirmTimeoutMs,
            pollIntervalMs: d.legacyConfirmIntervalMs,
            log: (m) => logAndEcho(`[update]   ${m}`),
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
            const {
              bazarr_legacy_translator_confirm_pending: _cleared,
              bazarr_legacy_translator_removed_at: _clearedAt,
              ...rest
            } = activeState;
            activeState = rest;
            legacyConfirmPending = false;
            legacyRemovedAtIso = undefined;
            saveState({
              ...activeState,
              last_updated_at: new Date(d.now()).toISOString(),
            });
          }
        } catch (err) {
          logAndEcho(
            `[update]   legacy translator confirmation skipped: ${(err as Error).message}`,
          );
        }
      } else if (bazarrApiKey) {
        try {
          const notice = await findLegacyTranslatorNotice("http://localhost:6767", bazarrApiKey);
          if (notice) {
            logAndEcho(
              "[update]   notice: Bazarr+ reports a legacy translator pause banner (sidecar not managed by this arrstack compose); confirm in the Bazarr+ UI once stopped",
            );
          }
        } catch (err) {
          logAndEcho(
            `[update]   could not check Bazarr+ announcements: ${(err as Error).message}`,
          );
        }
      }
    }

    const captureAfterStart = d.now();
    const after = await d.captureImages(composeFile);
    phaseTimes["capture-after"] = d.now() - captureAfterStart;
    summary = diffImages(before, after);

    const pruneStart = d.now();
    logAndEcho("[update] docker image prune -f");
    const prune = await d.pruneImages();
    phaseTimes["prune"] = d.now() - pruneStart;
    if (!prune.ok) {
      logAndEcho(`[update] warning: image prune failed: ${prune.message}`);
    } else if (prune.message) {
      writeLine(prune.message);
    }

    const total = d.now() - totalStart;
    logAndEcho("[update] summary");
    const updated = summary.filter((s) => s.changed);
    if (updated.length === 0) {
      logAndEcho("[update]   no service images changed");
    } else {
      for (const s of updated) {
        logAndEcho(`[update]   ${s.serviceId}: ${shortId(s.before)} -> ${shortId(s.after)}`);
      }
    }
    for (const [phase, ms] of Object.entries(phaseTimes)) {
      logAndEcho(`[update]   phase ${phase}: ${ms}ms`);
    }
    logAndEcho(`[update]   total: ${total}ms`);
    logAndEcho(`[update] done. Run 'arrstack doctor --install-dir ${shellQuote(installDir)}' to verify.`);
  } finally {
    try { fsyncSync(fd); } catch { /* ignore */ }
    closeSync(fd);
  }
}

async function regenerateInstallerConfig(
  installDir: string,
  state: State,
  log: (line: string) => void,
  execFn: ExecFn,
  beforeWriteCaddyfile?: () => void,
): Promise<ReturnType<typeof reconcileServices>> {
  // Reconcile retired services and sidecars (deunhealth, bazarr-docker-proxy)
  // in memory; state.json is persisted only after compose deployment succeeds.
  const reconciled = reconcileServices(state);
  for (const id of reconciled.removedRetired) {
    log(`[update]   removing retired service ${id} (now built into Bazarr+)`);
  }
  for (const id of reconciled.addedSidecars) {
    if (id === "deunhealth") {
      log("[update]   adding deunhealth sidecar (auto-restarts qBittorrent after a reboot)");
    } else if (id === "bazarr-docker-proxy") {
      log("[update]   adding bazarr-docker-proxy (Bazarr+ Docker OCI managed plugins)");
    }
  }
  for (const id of reconciled.removedSidecars) {
    if (id === "bazarr-docker-proxy") {
      log("[update]   removing bazarr-docker-proxy (Bazarr+ Docker OCI disabled)");
    }
  }
  const services = getServicesByIds(reconciled.state.services_enabled);

  const composePath = join(installDir, "docker-compose.yml");

  // state.vpn holds the NordVPN access token (not the WG key) for nordvpn
  // installs; resolve it to the real key before re-rendering compose, or the
  // regenerated file would carry the token as WIREGUARD_PRIVATE_KEY and gluetun
  // would reject it on the next `up`. NordVPN's temporary tokens expire after
  // ~30 days, so if the refresh fails, fall back to the WireGuard key already
  // baked into the current compose file rather than aborting the whole update.
  let effectiveVpn = state.vpn;
  try {
    effectiveVpn = await resolveVpnWireguardKey(state.vpn);
  } catch (err) {
    const existing = existingWireguardKey(installDir, composePath);
    if (!existing) throw err;
    effectiveVpn = { ...state.vpn, private_key: existing };
    log(
      `[update]   warning: could not refresh the NordVPN key ` +
        `(${(err as Error).message}); reusing the existing WireGuard key`,
    );
  }
  // Render BOTH files completely in memory before touching disk so a render
  // error in Caddyfile never leaves docker-compose.yml partially overwritten.
  const composeContent = renderCompose(services, {
    installDir,
    storageRoot: state.storage_root,
    extraPaths: state.extra_paths,
    puid: state.puid,
    pgid: state.pgid,
    timezone: state.timezone,
    apiKeys: state.api_keys,
    gpu: state.gpu,
    vpn: effectiveVpn,
    remoteMode: state.remote_access.mode,
  });

  const caddyfilePath = join(installDir, "Caddyfile");
  const caddyContent = renderCaddyfile(services, {
    mode: state.remote_access.mode,
    domain: state.remote_access.domain,
    localDns: state.local_dns,
    // Without this, an update re-renders qBittorrent's vhost back to
    // `reverse_proxy qbittorrent:8080`, which is unreachable under VPN.
    vpn: { enabled: state.vpn.enabled },
  });

  atomicWriteFileExclusive(composePath, composeContent, {
    mode: 0o600,
    uid: state.puid,
    gid: state.pgid,
    rootDir: installDir,
  });
  log(`[update]   wrote ${composePath}`);
  const prevCaddyContent = readRegularFileNoFollow(installDir, caddyfilePath);
  if (prevCaddyContent !== caddyContent) {
    if (
      reconciled.state.services_enabled.includes("caddy") ||
      state.services_enabled.includes("caddy")
    ) {
      let needsRecreate = prevCaddyContent !== null;
      if (!needsRecreate) {
        // When Caddyfile was absent on disk, check whether a Caddy container
        // already exists (fail-safe: recreate if Docker cannot confirm absence).
        const psCaddy = await execFn(
          ["docker", "compose", "-f", composePath, "ps", "-aq", "caddy"],
          { timeoutMs: 15_000 },
        );
        if (!psCaddy.ok) {
          log(
            `[update]   warning: could not inspect existing caddy container (${psCaddy.stderr.trim() || `exit ${psCaddy.code}`}); scheduling caddy recreate defensively`,
          );
          needsRecreate = true;
        } else {
          needsRecreate = psCaddy.stdout.trim().length > 0;
        }
      }
      if (needsRecreate) {
        beforeWriteCaddyfile?.();
      }
    }
    atomicWriteFileExclusive(caddyfilePath, caddyContent, {
      mode: 0o644,
      uid: state.puid,
      gid: state.pgid,
      rootDir: installDir,
    });
    log(`[update]   wrote ${caddyfilePath}`);
  }
  return reconciled;
}

// Recover the WireGuard private key already written into the current compose
// file, so an update can keep working when a NordVPN token can no longer be
// refreshed (e.g. an expired temporary token). Returns undefined if absent.
function existingWireguardKey(installDir: string, composePath: string): string | undefined {
  try {
    const raw = readRegularFileNoFollow(installDir, composePath);
    const m = raw?.match(/WIREGUARD_PRIVATE_KEY=(\S+)/);
    return m?.[1];
  } catch (err) {
    if (err instanceof UnsafePathError) throw err;
    return undefined;
  }
}

async function runHealthChecks(
  services: Service[],
  checkHealth: UpdateDeps["checkHealth"],
  log: (line: string) => void
): Promise<void> {
  const httpServices = services.filter((s) => s.health?.type === "http");
  if (httpServices.length === 0) return;
  log(`[update] health-checking ${httpServices.length} service(s)`);
  await Promise.all(
    httpServices.map(async (svc) => {
      const health = svc.health!;
      const url = `http://localhost:${health.port}${health.path ?? "/"}`;
      const ok = await checkHealth(url, 60_000);
      if (ok) {
        log(`[update]   ${svc.id}: healthy (${url})`);
      } else {
        log(`[update]   warning: ${svc.id} did not become healthy at ${url}; continuing`);
      }
    })
  );
}

async function reseedArrAdmins(
  installDir: string,
  state: State,
  seed: UpdateDeps["seedArrAdmin"],
  log: (line: string) => void,
): Promise<void> {
  const targets = ARR_AUTH_TARGETS.filter((t) => state.services_enabled.includes(t.id));
  if (targets.length === 0) return;

  const creds = readAdminCredentials(installDir);
  if (!creds) {
    log("[update]   admin.txt missing or unreadable; skipping arr admin recovery");
    return;
  }

  for (const target of targets) {
    try {
      const result = await seed({
        apiKey: state.api_keys[target.id] ?? "",
        username: state.admin.username,
        password: creds.password,
        baseUrl: `http://localhost:${target.port}`,
        apiVersion: target.apiVersion,
      });
      log(
        `[update]   ${target.id}: ${
          result === "seeded" ? "seeded admin credentials" : "admin login already configured"
        }`,
      );
    } catch (err) {
      log(
        `[update]   warning: could not verify ${target.id} admin login: ${(err as Error).message}`,
      );
    }
  }
}

function diffImages(before: Map<string, string>, after: Map<string, string>): UpdateSummary[] {
  const ids = new Set<string>([...before.keys(), ...after.keys()]);
  const out: UpdateSummary[] = [];
  for (const id of ids) {
    const b = before.get(id) ?? "";
    const a = after.get(id) ?? "";
    out.push({ serviceId: id, before: b, after: a, changed: b !== a });
  }
  out.sort((x, y) => x.serviceId.localeCompare(y.serviceId));
  return out;
}

function shortId(id: string): string {
  if (!id) return "(none)";
  const stripped = id.startsWith("sha256:") ? id.slice(7) : id;
  return stripped.slice(0, 12);
}

async function defaultRunStreaming(
  argv: string[],
  onLine: (line: string) => void
): Promise<{ ok: boolean; code: number | null }> {
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });

  const pump = async (stream: ReadableStream<Uint8Array> | null): Promise<void> => {
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (line.length > 0) onLine(line);
      }
    }
    buf += decoder.decode();
    if (buf.length > 0) onLine(buf.replace(/\r$/, ""));
  };

  await Promise.all([pump(proc.stdout as any), pump(proc.stderr as any)]);
  const code = await proc.exited;
  return { ok: code === 0, code };
}

async function defaultCaptureImages(composeFile: string): Promise<Map<string, string>> {
  const result = await exec(
    ["docker", "compose", "-f", composeFile, "images", "--format", "json"],
    { timeoutMs: 30_000 }
  );
  const out = new Map<string, string>();
  if (!result.ok) return out;
  const text = result.stdout.trim();
  if (!text) return out;

  const rows = parseComposeImagesJson(text);
  for (const row of rows) {
    if (!row.Service) continue;
    out.set(row.Service, row.ID ?? "");
  }
  return out;
}

interface ComposeImageRow {
  Service?: string;
  ID?: string;
}

function parseComposeImagesJson(text: string): ComposeImageRow[] {
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed as ComposeImageRow[];
  } catch { /* fall through to ndjson */ }
  const rows: ComposeImageRow[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed) as ComposeImageRow);
    } catch { /* skip */ }
  }
  return rows;
}

async function defaultPruneImages(): Promise<{ ok: boolean; message: string }> {
  const result = await exec(["docker", "image", "prune", "-f"], { timeoutMs: 120_000 });
  if (result.ok) return { ok: true, message: result.stdout };
  return { ok: false, message: result.stderr };
}

async function defaultCheckHealth(url: string, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (r.ok || r.status < 500) return true;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}
