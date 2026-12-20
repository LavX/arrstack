import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exec, type ExecResult } from "../lib/exec.js";

const OWNER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export type ExecFn = (
  cmd: string | string[],
  opts?: { timeoutMs?: number },
) => Promise<ExecResult>;

export interface OciCleanupResult {
  ownerId: string | null;
  removedContainers: string[];
  removedNetworks: string[];
}

export function readBazarrOciOwnerId(installDir: string): string | null {
  const path = join(installDir, "config", "bazarr", "provider_hub", "oci_owner_id");
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, "utf-8").trim();
    return OWNER_ID_RE.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

// When a user disables Bazarr+ Docker OCI managed containers, Bazarr+ loses
// access to the Docker proxy and can no longer idle-stop or clean up managed
// containers (such as Whisper GPU containers holding VRAM) or their private
// networks. Scope cleanup strictly to THIS Bazarr+ install using both
// bazarr-plus.managed=true and bazarr-plus.owner=<ownerId> so other Bazarr+
// instances on the same host are never touched.
export async function cleanupBazarrManagedOci(
  installDir: string,
  opts: { execFn?: ExecFn; log?: (msg: string) => void } = {},
): Promise<OciCleanupResult> {
  const run = opts.execFn ?? exec;
  const log = opts.log ?? (() => {});
  const ownerId = readBazarrOciOwnerId(installDir);
  if (!ownerId) {
    return { ownerId: null, removedContainers: [], removedNetworks: [] };
  }

  const managedFilter = "label=bazarr-plus.managed=true";
  const ownerFilter = `label=bazarr-plus.owner=${ownerId}`;

  const removedContainers: string[] = [];
  const ps = await run(
    ["docker", "ps", "-aq", "--filter", managedFilter, "--filter", ownerFilter],
    { timeoutMs: 15_000 },
  );
  if (ps.ok) {
    const ids = ps.stdout
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length > 0) {
      const rm = await run(["docker", "rm", "-f", ...ids], { timeoutMs: 30_000 });
      if (rm.ok) {
        removedContainers.push(...ids);
        log(`Removed ${ids.length} Bazarr+ managed OCI container(s)`);
      } else {
        log(`Warning: could not remove managed OCI containers: ${rm.stderr.trim()}`);
      }
    }
  }

  const removedNetworks: string[] = [];
  const netLs = await run(
    ["docker", "network", "ls", "-q", "--filter", managedFilter, "--filter", ownerFilter],
    { timeoutMs: 15_000 },
  );
  if (netLs.ok) {
    const netIds = netLs.stdout
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (netIds.length > 0) {
      const netRm = await run(["docker", "network", "rm", ...netIds], { timeoutMs: 30_000 });
      if (netRm.ok) {
        removedNetworks.push(...netIds);
        log(`Removed ${netIds.length} Bazarr+ managed OCI network(s)`);
      } else {
        log(`Warning: could not remove managed OCI networks: ${netRm.stderr.trim()}`);
      }
    }
  }

  return { ownerId, removedContainers, removedNetworks };
}
