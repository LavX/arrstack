import { readFileSync } from "node:fs";
import { join } from "node:path";
import { exec, type ExecResult } from "../lib/exec.js";

const OWNER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export type ExecFn = (
  cmd: string | string[],
  opts?: { timeoutMs?: number },
) => Promise<ExecResult>;

export type OwnerIdReadResult =
  | { status: "ok"; ownerId: string }
  | { status: "absent" }
  | { status: "unreadable"; error: string }
  | { status: "malformed"; error: string };

export interface OciCleanupResult {
  ownerId: string | null;
  removedContainers: string[];
  removedNetworks: string[];
  incomplete: boolean;
  errors: string[];
}

export function inspectBazarrOciOwnerId(installDir: string): OwnerIdReadResult {
  const path = join(installDir, "config", "bazarr", "provider_hub", "oci_owner_id");
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8").trim();
  } catch (err: any) {
    if (err && err.code === "ENOENT") {
      return { status: "absent" };
    }
    return {
      status: "unreadable",
      error: `could not read ${path}: ${err?.message ?? String(err)}`,
    };
  }
  if (!OWNER_ID_RE.test(raw)) {
    return {
      status: "malformed",
      error: `invalid owner ID format in ${path}`,
    };
  }
  return { status: "ok", ownerId: raw };
}

export function readBazarrOciOwnerId(installDir: string): string | null {
  const res = inspectBazarrOciOwnerId(installDir);
  return res.status === "ok" ? res.ownerId : null;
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
  const inspected = inspectBazarrOciOwnerId(installDir);
  if (inspected.status === "absent") {
    return {
      ownerId: null,
      removedContainers: [],
      removedNetworks: [],
      incomplete: false,
      errors: [],
    };
  }
  if (inspected.status !== "ok") {
    log(
      `Warning: OCI cleanup skipped (${inspected.error}); inspect managed containers manually with 'docker ps -a --filter label=bazarr-plus.managed=true'`,
    );
    return {
      ownerId: null,
      removedContainers: [],
      removedNetworks: [],
      incomplete: true,
      errors: [inspected.error],
    };
  }

  const ownerId = inspected.ownerId;
  const managedFilter = "label=bazarr-plus.managed=true";
  const ownerFilter = `label=bazarr-plus.owner=${ownerId}`;
  const errors: string[] = [];

  const removedContainers: string[] = [];
  const ps = await run(
    ["docker", "ps", "-aq", "--filter", managedFilter, "--filter", ownerFilter],
    { timeoutMs: 15_000 },
  );
  if (!ps.ok) {
    const msg = `could not list managed OCI containers: ${ps.stderr.trim() || `exit ${ps.code}`}`;
    errors.push(msg);
    log(`Warning: ${msg}`);
  } else {
    const ids = ps.stdout
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const id of ids) {
      const rm = await run(["docker", "rm", "-f", id], { timeoutMs: 30_000 });
      if (rm.ok) {
        removedContainers.push(id);
      } else {
        const msg = `could not remove managed OCI container ${id}: ${rm.stderr.trim() || `exit ${rm.code}`}`;
        errors.push(msg);
        log(`Warning: ${msg}`);
      }
    }
    if (removedContainers.length > 0) {
      log(`Removed ${removedContainers.length} Bazarr+ managed OCI container(s)`);
    }
  }

  const removedNetworks: string[] = [];
  const netLs = await run(
    ["docker", "network", "ls", "-q", "--filter", managedFilter, "--filter", ownerFilter],
    { timeoutMs: 15_000 },
  );
  if (!netLs.ok) {
    const msg = `could not list managed OCI networks: ${netLs.stderr.trim() || `exit ${netLs.code}`}`;
    errors.push(msg);
    log(`Warning: ${msg}`);
  } else {
    const netIds = netLs.stdout
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const netId of netIds) {
      const netRm = await run(["docker", "network", "rm", netId], { timeoutMs: 30_000 });
      if (netRm.ok) {
        removedNetworks.push(netId);
      } else {
        const msg = `could not remove managed OCI network ${netId}: ${netRm.stderr.trim() || `exit ${netRm.code}`}`;
        errors.push(msg);
        log(`Warning: ${msg}`);
      }
    }
    if (removedNetworks.length > 0) {
      log(`Removed ${removedNetworks.length} Bazarr+ managed OCI network(s)`);
    }
  }

  return {
    ownerId,
    removedContainers,
    removedNetworks,
    incomplete: errors.length > 0,
    errors,
  };
}
