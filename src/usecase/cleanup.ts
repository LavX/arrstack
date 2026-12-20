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
      // force:true already swallows ENOENT; any other error (e.g. EACCES on a
      // single nested file) should not abort the purge of the remaining entries.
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
 * When `docker compose down` exits non-zero, verify via `docker compose ps -a -q`
 * whether any compose containers still exist. Abort destructive teardown unless
 * confirmed empty so a running installation's config/state is never wiped underneath it.
 */
export async function assertComposeStopped(
  composeFile: string,
  downStderr: string,
  run: ExecFn,
): Promise<void> {
  const ps = await run(
    ["docker", "compose", "-f", composeFile, "ps", "-a", "-q"],
    { timeoutMs: 15_000 },
  );
  if (ps.ok && ps.stdout.trim() === "") {
    return;
  }
  const detail = downStderr.trim() || "docker compose down failed";
  const psDetail = ps.ok
    ? `containers still exist (${ps.stdout.trim().split(/\s+/).length})`
    : `could not verify containers stopped (${ps.stderr.trim() || `exit ${ps.code}`})`;
  throw new Error(
    `Cannot proceed with destructive teardown: ${detail}; ${psDetail}. ` +
      `Stop the stack cleanly first so running services and config/ are not corrupted.`,
  );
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
 * cleanup was incomplete).
 */
export async function resetInstallDirForFresh(
  installDir: string,
  opts: { execFn?: ExecFn; log?: (msg: string) => void; warn?: (msg: string) => void } = {},
): Promise<FreshResetResult> {
  const run = opts.execFn ?? exec;
  const log = opts.log ?? console.log;
  const warn = opts.warn ?? console.warn;

  const composeFile = join(installDir, "docker-compose.yml");
  if (existsSync(composeFile)) {
    log("Stopping and removing existing containers...");
    const down = await run(
      ["docker", "compose", "-f", composeFile, "down", "--remove-orphans"],
      { timeoutMs: 120_000 },
    );
    if (!down.ok) {
      warn(`docker compose down returned an error: ${down.stderr}`);
      await assertComposeStopped(composeFile, down.stderr, run);
    }
  }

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
  const ownerIdPreserved = ociCleanup.incomplete && existsSync(ownerPath);
  if (ownerIdPreserved && !purgeRes.preserved.includes(resolve(ownerPath))) {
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
