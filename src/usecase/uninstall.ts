import { join, resolve } from "node:path";
import { formatStateReadError, parseStateOrExplain } from "../state/store.js";
import { exec } from "../lib/exec.js";
import { readRegularFileNoFollow } from "../lib/fs.js";
import { cleanupBazarrManagedOci, type ExecFn } from "../wiring/bazarr-oci.js";
import {
  assertInstallRootUnchanged,
  ensureStackStopped,
  findMediaPurgeConflict,
  findMountedPurgeConflict,
  hasPinnedOciOwnerId,
  ociOwnerIdPath,
  pinInstallRoot,
  purgeInstallDirDetailed,
  validateInstallDirPath,
} from "./cleanup.js";

export interface UninstallDeps {
  execFn?: ExecFn;
}

export async function runUninstall(
  installDir: string,
  purge: boolean,
  deps: UninstallDeps = {},
): Promise<void> {
  const run = deps.execFn ?? exec;

  if (purge) {
    const installDirErr = validateInstallDirPath(installDir);
    if (installDirErr) {
      throw new Error(`Cannot proceed with uninstall --purge: ${installDirErr}`);
    }
  }

  // Pin the intended install root FIRST, before reading state.json or checking
  // media paths, so a concurrent root replacement cannot swap the directory
  // between state validation and destructive teardown.
  const pinResult = pinInstallRoot(installDir);
  if (pinResult.status === "missing") {
    throw new Error(`No state.json found in ${installDir}. Nothing to uninstall.`);
  }
  if (pinResult.status !== "ok") {
    throw new Error(
      `Cannot proceed with uninstall: could not safely pin install directory ${installDir}.`,
    );
  }
  const pinnedRoot = pinResult.root;

  try {
    const statePath = join(installDir, "state.json");
    let rawState: string | null;
    try {
      rawState = readRegularFileNoFollow(installDir, statePath, {
        rootFd: pinnedRoot.fd,
      });
    } catch (err: any) {
      throw formatStateReadError(err, statePath, installDir);
    }
    if (rawState === null) {
      throw new Error(`No state.json found in ${installDir}. Nothing to uninstall.`);
    }
    const state = parseStateOrExplain(rawState, statePath, installDir);

    if (purge) {
      const mediaConflict = findMediaPurgeConflict(installDir, [
        state.storage_root,
        ...(state.extra_paths ?? []),
      ]);
      if (mediaConflict) {
        throw new Error(`Cannot proceed with uninstall --purge: ${mediaConflict}`);
      }
      const mountConflict = findMountedPurgeConflict(installDir);
      if (mountConflict) {
        throw new Error(`Cannot proceed with uninstall --purge: ${mountConflict}`);
      }
    }

    assertInstallRootUnchanged(pinnedRoot, installDir);

    // Stop Compose containers and confirm none remain before removing managed OCI
    // resources or purging config/ (for both ordinary uninstall and --purge).
    await ensureStackStopped(installDir, {
      execFn: run,
      removeOrphans: true,
      log: (msg) => console.log(msg),
      warn: (msg) => console.warn(msg),
    });

    assertInstallRootUnchanged(pinnedRoot, installDir);

    // Clean up Bazarr+ managed OCI workers/networks (and cache volumes when purging)
    // AFTER stopping Bazarr+ and BEFORE purging config/ (which holds oci_owner_id).
    const ociCleanup = await cleanupBazarrManagedOci(installDir, {
      execFn: run,
      removeVolumes: purge,
      log: (msg) => console.log(msg),
      rootFd: pinnedRoot.fd,
    });
    if (ociCleanup.incomplete) {
      const filter = ociCleanup.ownerId
        ? `--filter label=bazarr-plus.managed=true --filter label=bazarr-plus.owner=${ociCleanup.ownerId}`
        : "--filter label=bazarr-plus.managed=true";
      const volHint = purge ? ` (and docker volume ls ${filter})` : "";
      console.warn(
        `Warning: Bazarr+ managed OCI cleanup was incomplete. Inspect leftover resources with: docker ps -a ${filter}${volHint}`,
      );
    }

    if (purge) {
      assertInstallRootUnchanged(pinnedRoot, installDir);
      const purgeRes = await purgeInstallDirDetailed(installDir, {
        preserveOciOwnerId: ociCleanup.incomplete,
        pinnedRoot,
      });
      for (const path of purgeRes.removed) {
        console.log(`Removed: ${path}`);
      }
      for (const path of purgeRes.preserved) {
        console.warn(`Preserved (partial purge): ${path}`);
      }
      const ownerPath = ociOwnerIdPath(installDir);
      if (
        ociCleanup.incomplete &&
        hasPinnedOciOwnerId(pinnedRoot) &&
        !purgeRes.preserved.includes(resolve(ownerPath))
      ) {
        console.warn(
          `Preserved ${ownerPath} so remaining OCI resources can be cleaned up.`,
        );
      }
      console.log(`Preserved: ${state.storage_root} (media data not deleted)`);
    } else {
      console.log(`Containers removed. Config and media data preserved.`);
      console.log(`  Config: ${join(installDir, "config")}`);
      console.log(`  Media:  ${state.storage_root}`);
      console.log(`Re-run with --purge to also remove config files.`);
    }
    if (ociCleanup.incomplete) {
      const ownerPath = ociOwnerIdPath(installDir);
      throw new Error(
        `Bazarr+ managed OCI cleanup was incomplete (${ociCleanup.errors.join("; ")}). Preserved ${ownerPath} so remaining OCI resources can be inspected and removed before proceeding.`,
      );
    }
  } finally {
    pinnedRoot.close();
  }
}
