import { existsSync, lstatSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { exec } from "../lib/exec.js";
import {
  cleanupBazarrManagedOci,
  type ExecFn,
  type OciCleanupResult,
} from "../wiring/bazarr-oci.js";

const PURGE_ENTRIES = [
  "state.json",
  "admin.txt",
  "docker-compose.yml",
  ".env",
  "Caddyfile",
  "FIRST-RUN.md",
  "install.log",
  "config",
  "caddy",
] as const;

export function ociOwnerIdPath(installDir: string): string {
  return join(installDir, "config", "bazarr", "provider_hub", "oci_owner_id");
}

export interface PurgeOptions {
  /**
   * When Bazarr+ managed OCI cleanup was incomplete (e.g. Docker daemon failed
   * or oci_owner_id was unreadable/malformed), preserve oci_owner_id IN PLACE on
   * disk so owner-scoped orphan cleanup remains possible even if the file cannot
   * be read by the current user.
   */
  preserveOciOwnerId?: boolean;
}

export interface PurgeDetailedResult {
  removed: string[];
  preserved: string[];
  partial: boolean;
}

function pathExistsNoFollow(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch (err: any) {
    if (err && err.code === "ENOENT") return false;
    // Permission or other stat error means something is there; treat as present.
    return true;
  }
}

/**
 * Recursively remove everything under `current` EXCEPT `keepPath` and its
 * ancestor directories. Leaves `keepPath` completely untouched in place (works
 * even when `keepPath` is mode 000 or owned by root).
 *
 * Checks `lstatSync` on every ancestor before descending so a symlink (e.g.
 * `config/bazarr -> /mnt/external`) is NEVER traversed into external host files.
 */
async function removeExceptInPlace(
  current: string,
  keepPath: string,
  preserved: string[],
): Promise<boolean> {
  const absCurrent = resolve(current);
  const absKeep = resolve(keepPath);
  if (absCurrent === absKeep) {
    preserved.push(absKeep);
    return true;
  }
  if (absKeep.startsWith(absCurrent + sep)) {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(absCurrent);
    } catch {
      preserved.push(absCurrent);
      return true;
    }
    // Never follow symlinks (or non-directories) while walking preserved ancestors.
    if (st.isSymbolicLink() || !st.isDirectory()) {
      preserved.push(absCurrent);
      return true;
    }
    let entries: string[];
    try {
      entries = readdirSync(absCurrent);
    } catch {
      // Unreadable ancestor directory: leave untouched so keepPath is safe.
      preserved.push(absCurrent);
      return true;
    }
    let anyPreserved = false;
    for (const name of entries) {
      if (await removeExceptInPlace(join(absCurrent, name), absKeep, preserved)) {
        anyPreserved = true;
      }
    }
    return anyPreserved;
  }
  await rm(absCurrent, { recursive: true, force: true });
  return false;
}

export async function purgeInstallDirDetailed(
  installDir: string,
  opts: PurgeOptions = {},
): Promise<PurgeDetailedResult> {
  const keepOwnerPath = opts.preserveOciOwnerId ? ociOwnerIdPath(installDir) : null;
  const shouldKeepInPlace = keepOwnerPath !== null && existsSync(keepOwnerPath);

  const removed: string[] = [];
  const preserved: string[] = [];
  let partial = false;

  for (const entry of PURGE_ENTRIES) {
    const target = join(installDir, entry);
    if (!pathExistsNoFollow(target)) {
      continue;
    }
    try {
      if (shouldKeepInPlace && entry === "config") {
        const kept = await removeExceptInPlace(target, keepOwnerPath, preserved);
        if (kept) {
          partial = true;
        } else {
          removed.push(target);
        }
      } else {
        await rm(target, { recursive: true, force: true });
        removed.push(target);
      }
    } catch {
      partial = true;
      preserved.push(target);
    }
  }

  return { removed, preserved, partial };
}

export async function purgeInstallDir(
  installDir: string,
  opts: PurgeOptions = {},
): Promise<string[]> {
  const res = await purgeInstallDirDetailed(installDir, opts);
  return res.removed;
}

/**
 * Stop the Compose stack for `installDir` and verify that no project containers
 * remain before destructive OCI cleanup or purge.
 *
 * - If `docker-compose.yml` exists: runs `docker compose down` and, if it fails,
 *   confirms via `docker compose ps -a -q` that zero containers remain.
 * - If `docker-compose.yml` is missing but install files exist: independently
 *   checks `docker ps -a -q --filter label=com.docker.compose.project.working_dir=<dir>`
 *   to confirm zero containers remain for this install directory.
 */
export async function ensureStackStopped(
  installDir: string,
  opts: {
    execFn?: ExecFn;
    removeOrphans?: boolean;
    log?: (msg: string) => void;
    warn?: (msg: string) => void;
  } = {},
): Promise<void> {
  const run = opts.execFn ?? exec;
  const log = opts.log ?? console.log;
  const warn = opts.warn ?? console.warn;
  const composeFile = join(installDir, "docker-compose.yml");

  if (existsSync(composeFile)) {
    log("Stopping and removing existing containers...");
    const downArgs = ["docker", "compose", "-f", composeFile, "down"];
    if (opts.removeOrphans) downArgs.push("--remove-orphans");
    const down = await run(downArgs, { timeoutMs: 120_000 });
    if (down.ok) {
      return;
    }
    warn(`docker compose down returned an error: ${down.stderr}`);
    const ps = await run(
      ["docker", "compose", "-f", composeFile, "ps", "-a", "-q"],
      { timeoutMs: 15_000 },
    );
    if (ps.ok && ps.stdout.trim() === "") {
      return;
    }
    const detail = down.stderr.trim() || "docker compose down failed";
    const psDetail = ps.ok
      ? `containers still exist (${ps.stdout.trim().split(/\s+/).length})`
      : `could not verify containers stopped (${ps.stderr.trim() || `exit ${ps.code}`})`;
    throw new Error(
      `Cannot proceed with destructive teardown: ${detail}; ${psDetail}. ` +
        `Stop the stack cleanly first so running services and config/ are not corrupted.`,
    );
  }

  const hasFootprint = PURGE_ENTRIES.some((entry) =>
    pathExistsNoFollow(join(installDir, entry)),
  );
  if (!hasFootprint) {
    return;
  }

  const workingDir = resolve(installDir);
  const ps = await run(
    [
      "docker",
      "ps",
      "-a",
      "-q",
      "--filter",
      `label=com.docker.compose.project.working_dir=${workingDir}`,
    ],
    { timeoutMs: 15_000 },
  );
  if (ps.ok && ps.stdout.trim() === "") {
    return;
  }
  const psDetail = ps.ok
    ? `project containers still exist (${ps.stdout.trim().split(/\s+/).length})`
    : `could not verify containers stopped (${ps.stderr.trim() || `exit ${ps.code}`})`;
  throw new Error(
    `Cannot proceed with destructive teardown: docker-compose.yml is missing and ${psDetail}. ` +
      `Stop the stack cleanly first so running services and config/ are not corrupted.`,
  );
}

export function validateInstallFlags(opts: {
  fresh?: boolean;
  resume?: boolean;
  yes?: boolean;
}): string | null {
  if (opts.fresh && opts.resume) {
    return "--fresh and --resume cannot be combined. Use '--fresh' for a clean wipe or '--resume' to continue an existing install.";
  }
  if (opts.yes && !opts.resume) {
    return "--yes requires --resume. Use 'arrstack install --resume --yes' to finish an existing install.";
  }
  return null;
}

export interface FreshResetResult {
  ociCleanup: OciCleanupResult;
  removed: string[];
  preserved: string[];
  partial: boolean;
  ownerIdPreserved: boolean;
}

/**
 * Shared destructive teardown for `arrstack install --fresh`: stops the Compose
 * stack (aborting if containers remain running), cleans up Bazarr+ managed OCI
 * containers/networks/cache volumes while `oci_owner_id` is still present, and
 * purges installer-owned files (preserving `oci_owner_id` in place if OCI
 * cleanup was incomplete, and aborting if any symlink or unsafe path remains).
 */
export async function resetInstallDirForFresh(
  installDir: string,
  opts: { execFn?: ExecFn; log?: (msg: string) => void; warn?: (msg: string) => void } = {},
): Promise<FreshResetResult> {
  const run = opts.execFn ?? exec;
  const log = opts.log ?? console.log;
  const warn = opts.warn ?? console.warn;

  await ensureStackStopped(installDir, {
    execFn: run,
    removeOrphans: true,
    log,
    warn,
  });

  const ociCleanup = await cleanupBazarrManagedOci(installDir, {
    execFn: run,
    removeVolumes: true,
    log,
  });
  if (ociCleanup.incomplete) {
    const filter = ociCleanup.ownerId
      ? `--filter label=bazarr-plus.managed=true --filter label=bazarr-plus.owner=${ociCleanup.ownerId}`
      : "--filter label=bazarr-plus.managed=true";
    warn(
      `Warning: Bazarr+ managed OCI cleanup was incomplete. Inspect leftover resources with: docker ps -a ${filter} (and docker volume ls ${filter})`,
    );
  }

  const purgeRes = await purgeInstallDirDetailed(installDir, {
    preserveOciOwnerId: ociCleanup.incomplete,
  });
  for (const path of purgeRes.removed) {
    log(`Removed: ${path}`);
  }
  for (const path of purgeRes.preserved) {
    warn(`Preserved (partial purge): ${path}`);
  }

  const ownerPath = ociOwnerIdPath(installDir);
  const absOwnerPath = resolve(ownerPath);
  const unsafePreserved = purgeRes.preserved.filter((p) => resolve(p) !== absOwnerPath);
  if (unsafePreserved.length > 0) {
    throw new Error(
      `Cannot continue fresh install: unsafe or non-removable path(s) remain in ${installDir} (${unsafePreserved.join(", ")}). ` +
        `Remove or relocate them manually before running 'arrstack install --fresh'.`,
    );
  }

  const ownerIdPreserved = ociCleanup.incomplete && existsSync(ownerPath);
  if (ownerIdPreserved && !purgeRes.preserved.includes(absOwnerPath)) {
    warn(`Preserved ${ownerPath} so remaining OCI resources can be cleaned up.`);
  }

  return {
    ociCleanup,
    removed: purgeRes.removed,
    preserved: purgeRes.preserved,
    partial: purgeRes.partial,
    ownerIdPreserved,
  };
}
