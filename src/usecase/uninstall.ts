import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { readStateOrExplain } from "../state/store.js";
import { exec } from "../lib/exec.js";
import { cleanupBazarrManagedOci, type ExecFn } from "../wiring/bazarr-oci.js";
import {
  assertComposeStopped,
  ociOwnerIdPath,
  purgeInstallDirDetailed,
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
  const state = readStateOrExplain(installDir);
  if (!state) {
    throw new Error(`No state.json found in ${installDir}. Nothing to uninstall.`);
  }

  const composeFile = join(installDir, "docker-compose.yml");

  console.log("Stopping and removing containers...");
  const down = await run(
    ["docker", "compose", "-f", composeFile, "down"],
    { timeoutMs: 120_000 },
  );
  if (!down.ok) {
    console.warn(`docker compose down returned an error: ${down.stderr}`);
    if (purge) {
      await assertComposeStopped(composeFile, down.stderr, run);
    }
  }

  // Clean up Bazarr+ managed OCI workers/networks (and cache volumes when purging)
  // AFTER stopping Bazarr+ and BEFORE purging config/ (which holds oci_owner_id).
  const ociCleanup = await cleanupBazarrManagedOci(installDir, {
    execFn: run,
    removeVolumes: purge,
    log: (msg) => console.log(msg),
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
    const purgeRes = await purgeInstallDirDetailed(installDir, {
      preserveOciOwnerId: ociCleanup.incomplete,
    });
    for (const path of purgeRes.removed) {
      console.log(`Removed: ${path}`);
    }
    for (const path of purgeRes.preserved) {
      console.warn(`Preserved (partial purge): ${path}`);
    }
    const ownerPath = ociOwnerIdPath(installDir);
    if (ociCleanup.incomplete && existsSync(ownerPath) && !purgeRes.preserved.includes(resolve(ownerPath))) {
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
}
