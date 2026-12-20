import { existsSync, readdirSync } from "node:fs";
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

/**
 * Recursively remove everything under `current` EXCEPT `keepPath` and its
 * ancestor directories. Leaves `keepPath` completely untouched in place (works
 * even when `keepPath` is mode 000 or owned by root).
 */
async function removeExceptInPlace(current: string, keepPath: string): Promise<void> {
  const absCurrent = resolve(current);
  const absKeep = resolve(keepPath);
  if (absCurrent === absKeep) return;
  if (absKeep.startsWith(absCurrent + sep)) {
    let entries: string[];
    try {
      entries = readdirSync(absCurrent);
    } catch {
      // If an ancestor directory cannot be listed, leave it untouched so keepPath is safe.
      return;
    }
    for (const name of entries) {
      await removeExceptInPlace(join(absCurrent, name), absKeep);
    }
    return;
  }
  await rm(absCurrent, { recursive: true, force: true });
}

export async function purgeInstallDir(
  installDir: string,
  opts: PurgeOptions = {},
): Promise<string[]> {
  const keepOwnerPath = opts.preserveOciOwnerId ? ociOwnerIdPath(installDir) : null;
  const shouldKeepInPlace = keepOwnerPath !== null && existsSync(keepOwnerPath);

  const removed: string[] = [];
  for (const entry of PURGE_ENTRIES) {
    const target = join(installDir, entry);
    try {
      if (shouldKeepInPlace && entry === "config") {
        await removeExceptInPlace(target, keepOwnerPath);
        removed.push(target);
      } else {
        await rm(target, { recursive: true, force: true });
        removed.push(target);
      }
    } catch {
      // force:true already swallows ENOENT; any other error (e.g. EACCES on a
      // single nested file) should not abort the purge of the remaining entries.
    }
  }

  return removed;
}

export interface FreshResetResult {
  ociCleanup: OciCleanupResult;
  removed: string[];
  ownerIdPreserved: boolean;
}

/**
 * Shared destructive teardown for `arrstack install --fresh`: stops the Compose
 * stack, cleans up Bazarr+ managed OCI containers/networks/cache volumes while
 * `oci_owner_id` is still present, and purges installer-owned files (preserving
 * `oci_owner_id` in place if OCI cleanup was incomplete).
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

  const removed = await purgeInstallDir(installDir, {
    preserveOciOwnerId: ociCleanup.incomplete,
  });
  for (const path of removed) {
    log(`Removed: ${path}`);
  }

  const ownerPath = ociOwnerIdPath(installDir);
  const ownerIdPreserved = ociCleanup.incomplete && existsSync(ownerPath);
  if (ownerIdPreserved) {
    warn(`Preserved ${ownerPath} so remaining OCI resources can be cleaned up.`);
  }

  return { ociCleanup, removed, ownerIdPreserved };
}
