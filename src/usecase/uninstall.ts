import { join } from "node:path";
import { readStateOrExplain } from "../state/store.js";
import { exec } from "../lib/exec.js";
import { cleanupBazarrManagedOci, type ExecFn } from "../wiring/bazarr-oci.js";
import { purgeInstallDir } from "./cleanup.js";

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
  }

  // Clean up Bazarr+ managed OCI workers/networks AFTER stopping Bazarr+ and
  // BEFORE purging config/ (which holds provider_hub/oci_owner_id).
  const ociCleanup = await cleanupBazarrManagedOci(installDir, {
    execFn: run,
    log: (msg) => console.log(msg),
  });
  if (ociCleanup.incomplete) {
    const filter = ociCleanup.ownerId
      ? `--filter label=bazarr-plus.managed=true --filter label=bazarr-plus.owner=${ociCleanup.ownerId}`
      : "--filter label=bazarr-plus.managed=true";
    console.warn(
      `Warning: Bazarr+ managed OCI cleanup was incomplete. Inspect leftover resources with: docker ps -a ${filter}`,
    );
  }

  if (purge) {
    const removed = await purgeInstallDir(installDir, {
      preserveOciOwnerId: ociCleanup.incomplete,
    });
    for (const path of removed) {
      console.log(`Removed: ${path}`);
    }
    if (ociCleanup.incomplete) {
      console.warn(
        `Preserved ${join(installDir, "config", "bazarr", "provider_hub", "oci_owner_id")} so remaining OCI resources can be cleaned up.`,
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
