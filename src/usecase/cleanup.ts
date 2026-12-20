import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { exec } from "../lib/exec.js";
import {
  cleanupBazarrManagedOci,
  validateBazarrOciOwnerPath,
  type ExecFn,
  type OciCleanupResult,
} from "../wiring/bazarr-oci.js";

const PURGE_ENTRIES = [
  "state.json",
  "state.json.tmp",
  "admin.txt",
  "docker-compose.yml",
  ".env",
  "Caddyfile",
  "FIRST-RUN.md",
  "install.log",
  "config",
  "caddy",
] as const;

const STATE_TMP_FILE_RE = /^\.state\.json\.\d+\.[0-9a-f]{16}\.tmp$/;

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
 * Also swallows per-child EACCES errors (such as Caddy's root-owned
 * `config/caddy/caddy` dir) while recording them in `preserved`.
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
  try {
    await rm(absCurrent, { recursive: true, force: true });
    return false;
  } catch {
    preserved.push(absCurrent);
    return true;
  }
}

export async function purgeInstallDirDetailed(
  installDir: string,
  opts: PurgeOptions = {},
): Promise<PurgeDetailedResult> {
  const keepOwnerPath = opts.preserveOciOwnerId ? ociOwnerIdPath(installDir) : null;
  const shouldKeepInPlace = keepOwnerPath !== null && pathExistsNoFollow(keepOwnerPath);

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
      // Non-fatal EACCES (e.g. Caddy's root-owned config/caddy/caddy directory)
      // leaves that path in `preserved` without aborting the rest of the purge.
      partial = true;
      preserved.push(target);
    }
  }

  // Also remove any orphaned randomized state temp files created by writeState().
  try {
    for (const name of readdirSync(installDir)) {
      if (!STATE_TMP_FILE_RE.test(name)) continue;
      const target = join(installDir, name);
      try {
        await rm(target, { force: true });
        removed.push(target);
      } catch {
        partial = true;
        preserved.push(target);
      }
    }
  } catch (err: any) {
    // Only ignore ENOENT (nonexistent installDir); surface EACCES/IO failures as partial.
    if (!err || err.code !== "ENOENT") {
      partial = true;
      preserved.push(installDir);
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
 * Independently verify via Compose working-directory label that zero containers
 * belonging to `installDir` remain on the Docker daemon (including orphans
 * omitted from the current docker-compose.yml).
 */
async function assertNoWorkingDirContainers(
  installDir: string,
  run: ExecFn,
  context: string,
): Promise<void> {
  // List all Compose-managed containers with their working_dir label and
  // canonicalize BOTH the requested installDir AND each container's label path
  // so path aliases (e.g. /home <-> /var/home on Fedora Atomic) match in BOTH
  // directions with a single Docker call.
  const targetPaths = new Set<string>([resolve(installDir)]);
  try {
    targetPaths.add(realpathSync(installDir));
  } catch {
    // Directory may not exist; lexical spelling alone is fine.
  }

  const ps = await run(
    [
      "docker",
      "ps",
      "-a",
      "--filter",
      "label=com.docker.compose.project.working_dir",
      "--format",
      '{"id":{{json .ID}},"dir":{{json (.Label "com.docker.compose.project.working_dir")}}}',
    ],
    { timeoutMs: 15_000 },
  );
  if (!ps.ok) {
    throw new Error(
      `Cannot proceed with destructive teardown: ${context}; could not verify containers stopped (${ps.stderr.trim() || `exit ${ps.code}`}). ` +
        `Stop the stack cleanly first so running services and config/ are not corrupted.`,
    );
  }
  const matchingIds: string[] = [];
  for (const line of ps.stdout.split(/\r?\n/)) {
    if (line === "") continue;
    let parsed: { id?: unknown; dir?: unknown };
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(
        `Cannot proceed with destructive teardown: ${context}; could not parse docker ps output while verifying containers stopped. ` +
          `Stop the stack cleanly first so running services and config/ are not corrupted.`,
      );
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.id !== "string" ||
      !parsed.id ||
      typeof parsed.dir !== "string" ||
      !parsed.dir
    ) {
      throw new Error(
        `Cannot proceed with destructive teardown: ${context}; malformed docker ps record while verifying containers stopped. ` +
          `Stop the stack cleanly first so running services and config/ are not corrupted.`,
      );
    }
    const labelDir = parsed.dir;
    const labelResolved = resolve(labelDir);
    let labelReal: string | null = null;
    try {
      labelReal = realpathSync(labelDir);
    } catch {
      labelReal = null;
    }
    if (targetPaths.has(labelResolved) || (labelReal !== null && targetPaths.has(labelReal))) {
      matchingIds.push(parsed.id);
    }
  }
  if (matchingIds.length > 0) {
    throw new Error(
      `Cannot proceed with destructive teardown: ${context}; project containers still exist (${matchingIds.length}). ` +
        `Stop the stack cleanly first so running services and config/ are not corrupted.`,
    );
  }
}

/**
 * Stop the Compose stack for `installDir` and verify that no project containers
 * remain before destructive OCI cleanup or purge.
 *
 * - If `docker-compose.yml` exists: runs `docker compose down --remove-orphans`,
 *   checks `docker compose ps -a -q` on failure, and ALSO verifies zero remaining
 *   containers by working-directory label even after a successful `down` so
 *   surviving orphans are never missed.
 * - If `docker-compose.yml` is missing but install files exist: independently
 *   checks `docker ps -a -q --filter label=com.docker.compose.project.working_dir=<dir>`.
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
    if (opts.removeOrphans !== false) downArgs.push("--remove-orphans");
    const down = await run(downArgs, { timeoutMs: 120_000 });
    if (!down.ok) {
      warn(`docker compose down returned an error: ${down.stderr}`);
      const ps = await run(
        ["docker", "compose", "-f", composeFile, "ps", "-a", "-q"],
        { timeoutMs: 15_000 },
      );
      if (!ps.ok || ps.stdout.trim() !== "") {
        const detail = down.stderr.trim() || "docker compose down failed";
        const psDetail = ps.ok
          ? `containers still exist (${ps.stdout.trim().split(/\s+/).length})`
          : `could not verify containers stopped (${ps.stderr.trim() || `exit ${ps.code}`})`;
        throw new Error(
          `Cannot proceed with destructive teardown: ${detail}; ${psDetail}. ` +
            `Stop the stack cleanly first so running services and config/ are not corrupted.`,
        );
      }
    }
    // Always verify via working-directory label that no orphan project containers
    // remain, even when `docker compose down` exited 0.
    await assertNoWorkingDirContainers(
      installDir,
      run,
      down.ok ? "orphan containers remain after docker compose down" : (down.stderr.trim() || "docker compose down failed"),
    );
    return;
  }

  const hasFootprint = PURGE_ENTRIES.some((entry) =>
    pathExistsNoFollow(join(installDir, entry)),
  );
  if (!hasFootprint) {
    return;
  }

  await assertNoWorkingDirContainers(
    installDir,
    run,
    "docker-compose.yml is missing",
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
 * Shared destructive teardown for `arrstack install --fresh`:
 * 1. Validates that the OCI owner path chain contains no symlinks or unsafe
 *    non-directory/non-file entries BEFORE deleting anything.
 * 2. Stops the Compose stack and confirms zero project containers remain.
 * 3. Cleans up Bazarr+ managed OCI containers/networks/cache volumes while
 *    `oci_owner_id` is still present.
 * 4. Purges installer-owned files (preserving a real `oci_owner_id` file in
 *    place if OCI cleanup was incomplete, and warning without aborting on
 *    unrelated EACCES leftovers such as Caddy's root-owned config/caddy/caddy).
 */
export async function resetInstallDirForFresh(
  installDir: string,
  opts: { execFn?: ExecFn; log?: (msg: string) => void; warn?: (msg: string) => void } = {},
): Promise<FreshResetResult> {
  const run = opts.execFn ?? exec;
  const log = opts.log ?? console.log;
  const warn = opts.warn ?? console.warn;

  // Preflight the OCI owner path chain BEFORE stopping containers or deleting
  // state.json / admin.txt so symlinked config/bazarr or non-regular oci_owner_id
  // aborts cleanly with zero data loss and zero Docker mutations.
  const ownerPathCheck = validateBazarrOciOwnerPath(installDir);
  if (ownerPathCheck.status === "unsafe") {
    throw new Error(
      `Cannot continue fresh install: ${ownerPathCheck.error}. ` +
        `Remove or relocate it manually before running 'arrstack install --fresh'.`,
    );
  }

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

  // Re-evaluate post-shutdown so an oci_owner_id created by Bazarr+ right
  // before shutdown completed is still preserved if OCI cleanup was incomplete.
  const postOwnerCheck = validateBazarrOciOwnerPath(installDir);
  if (postOwnerCheck.status === "unsafe") {
    throw new Error(
      `Cannot continue fresh install: ${postOwnerCheck.error}. ` +
        `Remove or relocate it manually before running 'arrstack install --fresh'.`,
    );
  }
  const preserveOwner =
    ociCleanup.incomplete &&
    (postOwnerCheck.status === "ok" || postOwnerCheck.status === "unreadable");
  const purgeRes = await purgeInstallDirDetailed(installDir, {
    preserveOciOwnerId: preserveOwner,
  });
  for (const path of purgeRes.removed) {
    log(`Removed: ${path}`);
  }
  for (const path of purgeRes.preserved) {
    warn(`Preserved (partial purge): ${path}`);
  }

  const ownerPath = ociOwnerIdPath(installDir);
  const absOwnerPath = resolve(ownerPath);
  const ownerIdPreserved = preserveOwner && pathExistsNoFollow(ownerPath);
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
