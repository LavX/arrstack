import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exec, type ExecResult } from "../lib/exec.js";

// Matches Bazarr+ 2.8.3 bazarr/provider_hub/runtime/oci.py OWNER_ID_RE & _CONTAINER_ID_RE.
const OWNER_ID_RE = /^[0-9a-f]{16}$/;
const CONTAINER_ID_RE = /^[0-9a-f]{12,64}$/;
const MANAGED_LABEL = "bazarr-plus.managed";
const OWNER_LABEL = "bazarr-plus.owner";
const CREATOR_LABEL = "bazarr-plus.creator";
const NOT_FOUND_RE = /no such (object|container|network)/i;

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
  skippedForeignContainers: string[];
  skippedForeignNetworks: string[];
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
      error: `invalid owner ID format in ${path} (expected 16 lowercase hex chars)`,
    };
  }
  return { status: "ok", ownerId: raw };
}

export function readBazarrOciOwnerId(installDir: string): string | null {
  const res = inspectBazarrOciOwnerId(installDir);
  return res.status === "ok" ? res.ownerId : null;
}

type CreatorVerdict =
  | { status: "ours" }
  | { status: "foreign"; creator: string }
  | { status: "error"; error: string };

async function resolveSelfBazarrContainerId(
  installDir: string,
  run: ExecFn,
  errors: string[],
  log: (msg: string) => void,
): Promise<string | null> {
  const composeFile = join(installDir, "docker-compose.yml");
  if (!existsSync(composeFile)) {
    return null;
  }
  const ps = await run(
    ["docker", "compose", "-f", composeFile, "ps", "-a", "--no-trunc", "-q", "bazarr"],
    { timeoutMs: 15_000 },
  );
  if (!ps.ok) {
    const msg = `could not resolve this install's bazarr container ID: ${ps.stderr.trim() || `exit ${ps.code}`}`;
    errors.push(msg);
    log(`Warning: ${msg}`);
    return null;
  }
  const ids = ps.stdout
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0) return null;
  const candidate = ids[0];
  if (!CONTAINER_ID_RE.test(candidate)) {
    const msg = `unexpected bazarr container ID format from docker compose ps: ${candidate}`;
    errors.push(msg);
    log(`Warning: ${msg}`);
    return null;
  }
  if (candidate.length === 64) {
    return candidate;
  }
  const fullInsp = await run(
    ["docker", "inspect", "--type", "container", "--format", "{{.Id}}", candidate],
    { timeoutMs: 15_000 },
  );
  const fullId = fullInsp.ok ? fullInsp.stdout.trim() : "";
  if (fullId.length === 64 && CONTAINER_ID_RE.test(fullId)) {
    return fullId;
  }
  return candidate;
}

/**
 * Mirrors Bazarr+ 2.8.3 `_creator_elsewhere` (bazarr/provider_hub/runtime/oci.py):
 * if a managed object carries `bazarr-plus.creator` naming another container that
 * still exists on the Docker daemon (e.g. a copied config running alongside this
 * install), leave it untouched. A daemon error also fails closed.
 */
async function checkCreatorOwnership(
  run: ExecFn,
  labels: Record<string, unknown> | undefined,
  selfId: string | null,
): Promise<CreatorVerdict> {
  const rawCreator = labels?.[CREATOR_LABEL];
  const creator = typeof rawCreator === "string" ? rawCreator.trim() : "";
  if (!creator || (selfId && creator === selfId)) {
    return { status: "ours" };
  }
  const inspect = await run(
    ["docker", "inspect", "--type", "container", "--format", "{{.Id}}", creator],
    { timeoutMs: 15_000 },
  );
  if (inspect.ok) {
    return { status: "foreign", creator };
  }
  if (NOT_FOUND_RE.test(inspect.stderr)) {
    return { status: "ours" };
  }
  return {
    status: "error",
    error: `could not verify creator container ${creator}: ${inspect.stderr.trim() || `exit ${inspect.code}`}`,
  };
}

function hasOurLabels(
  labels: Record<string, unknown> | undefined,
  ownerId: string,
): boolean {
  return (
    labels !== undefined &&
    labels[MANAGED_LABEL] === "true" &&
    labels[OWNER_LABEL] === ownerId
  );
}

// When a user disables Bazarr+ Docker OCI managed containers, uninstalls, or
// starts a --fresh install, Bazarr+ can no longer idle-stop or clean up managed
// containers (such as Whisper GPU containers holding VRAM) or their private
// networks. Scope cleanup strictly to THIS Bazarr+ install: require
// bazarr-plus.managed=true, bazarr-plus.owner=<ownerId>, re-inspect every
// candidate before removal, act on verified full IDs, never remove Bazarr+'s
// own container, and protect objects created by another still-existing Bazarr+
// container (shared/copied oci_owner_id).
export async function cleanupBazarrManagedOci(
  installDir: string,
  opts: { execFn?: ExecFn; log?: (msg: string) => void; selfContainerId?: string | null } = {},
): Promise<OciCleanupResult> {
  const run = opts.execFn ?? exec;
  const log = opts.log ?? (() => {});
  const inspected = inspectBazarrOciOwnerId(installDir);
  if (inspected.status === "absent") {
    return {
      ownerId: null,
      removedContainers: [],
      removedNetworks: [],
      skippedForeignContainers: [],
      skippedForeignNetworks: [],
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
      skippedForeignContainers: [],
      skippedForeignNetworks: [],
      incomplete: true,
      errors: [inspected.error],
    };
  }

  const ownerId = inspected.ownerId;
  const managedFilter = `label=${MANAGED_LABEL}=true`;
  const ownerFilter = `label=${OWNER_LABEL}=${ownerId}`;
  const errors: string[] = [];
  const selfId =
    opts.selfContainerId !== undefined
      ? opts.selfContainerId
      : await resolveSelfBazarrContainerId(installDir, run, errors, log);

  const removedContainers: string[] = [];
  const skippedForeignContainers: string[] = [];
  const ps = await run(
    ["docker", "ps", "-a", "--no-trunc", "-q", "--filter", managedFilter, "--filter", ownerFilter],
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
      const insp = await run(
        ["docker", "inspect", "--type", "container", "--format", "{{json .}}", id],
        { timeoutMs: 15_000 },
      );
      if (!insp.ok) {
        if (NOT_FOUND_RE.test(insp.stderr)) continue;
        const msg = `could not inspect managed OCI container ${id}: ${insp.stderr.trim() || `exit ${insp.code}`}`;
        errors.push(msg);
        log(`Warning: ${msg}`);
        continue;
      }
      let info: { Id?: unknown; Config?: { Labels?: Record<string, unknown> } };
      try {
        info = JSON.parse(insp.stdout.trim());
      } catch {
        const msg = `could not parse docker inspect output for container ${id}`;
        errors.push(msg);
        log(`Warning: ${msg}`);
        continue;
      }
      const fullId = typeof info?.Id === "string" ? info.Id.trim() : "";
      const labels =
        info?.Config?.Labels && typeof info.Config.Labels === "object"
          ? info.Config.Labels
          : undefined;
      if (!CONTAINER_ID_RE.test(fullId)) {
        const msg = `invalid container ID returned when inspecting ${id}`;
        errors.push(msg);
        log(`Warning: ${msg}`);
        continue;
      }
      if (selfId && fullId === selfId) {
        continue;
      }
      if (!hasOurLabels(labels, ownerId)) {
        continue;
      }
      const creatorCheck = await checkCreatorOwnership(run, labels, selfId);
      if (creatorCheck.status === "foreign") {
        skippedForeignContainers.push(fullId);
        log(
          `Skipped managed OCI container ${fullId.slice(0, 12)} owned by another active Bazarr+ container (${creatorCheck.creator.slice(0, 12)})`,
        );
        continue;
      }
      if (creatorCheck.status === "error") {
        errors.push(creatorCheck.error);
        log(`Warning: ${creatorCheck.error}`);
        continue;
      }
      const rm = await run(["docker", "rm", "-f", fullId], { timeoutMs: 30_000 });
      if (rm.ok) {
        removedContainers.push(fullId);
      } else {
        const msg = `could not remove managed OCI container ${fullId}: ${rm.stderr.trim() || `exit ${rm.code}`}`;
        errors.push(msg);
        log(`Warning: ${msg}`);
      }
    }
    if (removedContainers.length > 0) {
      log(`Removed ${removedContainers.length} Bazarr+ managed OCI container(s)`);
    }
  }

  const removedNetworks: string[] = [];
  const skippedForeignNetworks: string[] = [];
  const netLs = await run(
    ["docker", "network", "ls", "--no-trunc", "-q", "--filter", managedFilter, "--filter", ownerFilter],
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
      const insp = await run(
        ["docker", "network", "inspect", "--format", "{{json .}}", netId],
        { timeoutMs: 15_000 },
      );
      if (!insp.ok) {
        if (NOT_FOUND_RE.test(insp.stderr)) continue;
        const msg = `could not inspect managed OCI network ${netId}: ${insp.stderr.trim() || `exit ${insp.code}`}`;
        errors.push(msg);
        log(`Warning: ${msg}`);
        continue;
      }
      let info: { Id?: unknown; Labels?: Record<string, unknown> };
      try {
        info = JSON.parse(insp.stdout.trim());
      } catch {
        const msg = `could not parse docker network inspect output for network ${netId}`;
        errors.push(msg);
        log(`Warning: ${msg}`);
        continue;
      }
      const fullNetId = typeof info?.Id === "string" ? info.Id.trim() : "";
      const labels =
        info?.Labels && typeof info.Labels === "object" ? info.Labels : undefined;
      if (!CONTAINER_ID_RE.test(fullNetId)) {
        const msg = `invalid network ID returned when inspecting ${netId}`;
        errors.push(msg);
        log(`Warning: ${msg}`);
        continue;
      }
      if (!hasOurLabels(labels, ownerId)) {
        continue;
      }
      const creatorCheck = await checkCreatorOwnership(run, labels, selfId);
      if (creatorCheck.status === "foreign") {
        skippedForeignNetworks.push(fullNetId);
        log(
          `Skipped managed OCI network ${fullNetId.slice(0, 12)} owned by another active Bazarr+ container (${creatorCheck.creator.slice(0, 12)})`,
        );
        continue;
      }
      if (creatorCheck.status === "error") {
        errors.push(creatorCheck.error);
        log(`Warning: ${creatorCheck.error}`);
        continue;
      }
      const netRm = await run(["docker", "network", "rm", fullNetId], { timeoutMs: 30_000 });
      if (netRm.ok) {
        removedNetworks.push(fullNetId);
      } else {
        const msg = `could not remove managed OCI network ${fullNetId}: ${netRm.stderr.trim() || `exit ${netRm.code}`}`;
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
    skippedForeignContainers,
    skippedForeignNetworks,
    incomplete: errors.length > 0,
    errors,
  };
}
