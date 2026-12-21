import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { exec, type ExecResult } from "../lib/exec.js";
import { readRegularFileBufferNoFollow, UnsafePathError } from "../lib/fs.js";

// Matches Bazarr+ 2.8.3 bazarr/provider_hub/runtime/oci.py & docker_api.py contracts.
const OWNER_ID_RE = /^[0-9a-f]{16}$/;
const CONTAINER_ID_RE = /^[0-9a-f]{12,64}$/;
const FULL_HEX_ID_RE = /^[0-9a-f]{64}$/;
const PLUGIN_ID_RE = /^[a-z][a-z0-9_]{1,63}$/;
const MANAGED_LABEL = "bazarr-plus.managed";
const OWNER_LABEL = "bazarr-plus.owner";
const PLUGIN_LABEL = "bazarr-plus.plugin";
const ROLE_LABEL = "bazarr-plus.role";
const ROLE_CACHE = "cache";
const CREATOR_LABEL = "bazarr-plus.creator";
const NOT_FOUND_RE = /(no such (object|container|network|volume)|(?:container|network|volume)\s+\S+\s+not found)/i;
const NO_SUCH_SERVICE_RE = /no such service:\s*bazarr\b/i;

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
  removedVolumes: string[];
  skippedForeignContainers: string[];
  skippedForeignNetworks: string[];
  skippedForeignVolumes: string[];
  incomplete: boolean;
  errors: string[];
}

export type OwnerPathValidation =
  | { status: "ok"; path: string }
  | { status: "absent" }
  | { status: "unreadable"; error: string }
  | { status: "unsafe"; path: string; error: string };

/**
 * Validate every path component of `<installDir>/config/bazarr/provider_hub/oci_owner_id`
 * with `lstatSync` (never following symlinks):
 * - Every ancestor (`config`, `config/bazarr`, `config/bazarr/provider_hub`) must be a real directory.
 * - `oci_owner_id` itself must be a real regular file (not a symlink, directory, or special file).
 */
export function validateBazarrOciOwnerPath(
  installDir: string,
  opts: { rootFd?: number } = {},
): OwnerPathValidation {
  const base = opts.rootFd !== undefined ? `/proc/self/fd/${opts.rootFd}` : installDir;
  const ancestorSegs = [
    ["config"],
    ["config", "bazarr"],
    ["config", "bazarr", "provider_hub"],
  ] as const;
  for (const segs of ancestorSegs) {
    const opPath = join(base, ...segs);
    const displayPath = join(installDir, ...segs);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(opPath);
    } catch (err: any) {
      if (err && err.code === "ENOENT") return { status: "absent" };
      return {
        status: "unreadable",
        error: `could not inspect ${displayPath}: ${err?.message ?? String(err)}`,
      };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return {
        status: "unsafe",
        path: displayPath,
        error: `refusing to traverse symlink or non-directory in OCI owner path: ${displayPath}`,
      };
    }
  }
  const ownerOpPath = join(base, "config", "bazarr", "provider_hub", "oci_owner_id");
  const ownerPath = join(installDir, "config", "bazarr", "provider_hub", "oci_owner_id");
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(ownerOpPath);
  } catch (err: any) {
    if (err && err.code === "ENOENT") return { status: "absent" };
    return {
      status: "unreadable",
      error: `could not inspect ${ownerPath}: ${err?.message ?? String(err)}`,
    };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      status: "unsafe",
      path: ownerPath,
      error: `OCI owner path is not a regular file: ${ownerPath}`,
    };
  }
  return { status: "ok", path: ownerPath };
}

export function inspectBazarrOciOwnerId(
  installDir: string,
  opts: { rootFd?: number } = {},
): OwnerIdReadResult {
  const path = join(installDir, "config", "bazarr", "provider_hub", "oci_owner_id");
  let rawBytes: Buffer | null;
  try {
    // Uses pinned directory FDs + O_NOFOLLOW | O_NONBLOCK | O_NOCTTY + fstat
    // regular-file verification so symlinks and FIFOs can never be followed or hang.
    rawBytes = readRegularFileBufferNoFollow(installDir, path, { rootFd: opts.rootFd });
  } catch (err: any) {
    if (err instanceof UnsafePathError) {
      return { status: "malformed", error: err.message };
    }
    return {
      status: "unreadable",
      error: `could not read ${path}: ${err?.message ?? String(err)}`,
    };
  }
  if (rawBytes === null) {
    return { status: "absent" };
  }
  // Match Bazarr+ 2.8.3 oci.py:273-278 ASCII decoding: reject any non-ASCII byte
  // (including UTF-8 BOM or Unicode whitespace) rather than silently stripping it.
  for (const byte of rawBytes) {
    if (byte >= 0x80) {
      return {
        status: "malformed",
        error: `non-ASCII byte in ${path} (expected 16 lowercase hex ASCII chars)`,
      };
    }
  }
  const raw = rawBytes.toString("ascii").trim();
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

type SelfIdResolution =
  | { status: "found"; id: string }
  | { status: "absent" }
  | { status: "failed"; error: string };

type CreatorVerdict =
  | { status: "ours" }
  | { status: "foreign"; creator: string }
  | { status: "error"; error: string };

async function resolveSelfBazarrContainerId(
  installDir: string,
  run: ExecFn,
): Promise<SelfIdResolution> {
  const composeFile = join(installDir, "docker-compose.yml");
  if (!existsSync(composeFile)) {
    return { status: "absent" };
  }
  const ps = await run(
    ["docker", "compose", "-f", composeFile, "ps", "-a", "--no-trunc", "-q", "bazarr"],
    { timeoutMs: 15_000 },
  );
  if (!ps.ok) {
    // When the user removed Bazarr+ from the compose stack, `compose ps bazarr`
    // exits non-zero with "no such service: bazarr". Treat that as confirmed absence.
    if (NO_SUCH_SERVICE_RE.test(ps.stderr)) {
      return { status: "absent" };
    }
    return {
      status: "failed",
      error: `could not resolve this install's bazarr container ID: ${ps.stderr.trim() || `exit ${ps.code}`}`,
    };
  }
  const ids = ps.stdout
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0) return { status: "absent" };
  const candidate = ids[0];
  if (!CONTAINER_ID_RE.test(candidate)) {
    return {
      status: "failed",
      error: `unexpected bazarr container ID format from docker compose ps: ${candidate}`,
    };
  }
  if (FULL_HEX_ID_RE.test(candidate)) {
    return { status: "found", id: candidate };
  }
  // Compose returned a truncated ID: expand to full 64-char ID; fail closed if expansion fails.
  const fullInsp = await run(
    ["docker", "inspect", "--type", "container", "--format", "{{.Id}}", candidate],
    { timeoutMs: 15_000 },
  );
  if (!fullInsp.ok) {
    if (NOT_FOUND_RE.test(fullInsp.stderr)) {
      return { status: "absent" };
    }
    return {
      status: "failed",
      error: `could not expand short bazarr container ID ${candidate}: ${fullInsp.stderr.trim() || `exit ${fullInsp.code}`}`,
    };
  }
  const fullId = fullInsp.stdout.trim();
  if (!FULL_HEX_ID_RE.test(fullId)) {
    return {
      status: "failed",
      error: `docker inspect returned non-full bazarr container ID for ${candidate}`,
    };
  }
  return { status: "found", id: fullId };
}

function isSelfContainer(fullId: string, selfId: string | null): boolean {
  if (!selfId) return false;
  return fullId === selfId || (selfId.length < 64 && fullId.startsWith(selfId));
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
  if (!creator || (selfId && FULL_HEX_ID_RE.test(selfId) && creator === selfId)) {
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

/**
 * Mirrors Bazarr+ 2.8.3 `_detach_self` (bazarr/provider_hub/runtime/oci.py:2164-2183):
 * disconnect ONLY this install's verified Bazarr+ container if attached to a
 * managed front network before `docker network rm`. Unrelated endpoints stay attached.
 */
async function detachSelfFromNetwork(
  run: ExecFn,
  fullNetId: string,
  attached: Record<string, unknown> | undefined,
  selfId: string | null,
): Promise<string | null> {
  if (!selfId || !attached || typeof attached !== "object") return null;
  const selfAttached = Object.keys(attached).some(
    (key) => key === selfId || key.startsWith(selfId) || selfId.startsWith(key),
  );
  if (!selfAttached) return null;
  const disc = await run(
    ["docker", "network", "disconnect", "-f", fullNetId, selfId],
    { timeoutMs: 15_000 },
  );
  if (disc.ok || NOT_FOUND_RE.test(disc.stderr)) return null;
  return `could not disconnect bazarr container ${selfId.slice(0, 12)} from managed OCI network ${fullNetId}: ${disc.stderr.trim() || `exit ${disc.code}`}`;
}

export interface OciCleanupOptions {
  execFn?: ExecFn;
  log?: (msg: string) => void;
  selfContainerId?: string | null;
  /**
   * Remove Bazarr+ managed cache volumes (`bazarr-plus-<owner8>-<plugin>-cache`).
   * Set ONLY on destructive purge (`uninstall --purge` and `install --fresh`),
   * never when merely disabling OCI on reconfigure/update (Bazarr+ preserves cache
   * volumes across restarts and disable/re-enable).
   */
  removeVolumes?: boolean;
  /**
   * Optional pre-pinned install root FD so `oci_owner_id` is read relative to
   * the retained root descriptor rather than reopening `installDir` by path.
   */
  rootFd?: number;
}

// When a user disables Bazarr+ Docker OCI managed containers, uninstalls, or
// starts a --fresh install, Bazarr+ can no longer idle-stop or clean up managed
// containers (such as Whisper GPU containers holding VRAM) or their private
// networks. Scope cleanup strictly to THIS Bazarr+ install: require
// bazarr-plus.managed=true, bazarr-plus.owner=<ownerId>, re-inspect every
// candidate before removal, act on verified 64-char full IDs, never remove
// Bazarr+'s own container, and protect objects created by another still-existing
// Bazarr+ container (shared/copied oci_owner_id).
export async function cleanupBazarrManagedOci(
  installDir: string,
  opts: OciCleanupOptions = {},
): Promise<OciCleanupResult> {
  const run = opts.execFn ?? exec;
  const log = opts.log ?? (() => {});
  const emptyResult = (
    ownerId: string | null,
    incomplete: boolean,
    errors: string[],
  ): OciCleanupResult => ({
    ownerId,
    removedContainers: [],
    removedNetworks: [],
    removedVolumes: [],
    skippedForeignContainers: [],
    skippedForeignNetworks: [],
    skippedForeignVolumes: [],
    incomplete,
    errors,
  });

  const inspected = inspectBazarrOciOwnerId(installDir, { rootFd: opts.rootFd });
  if (inspected.status === "absent") {
    return emptyResult(null, false, []);
  }
  if (inspected.status !== "ok") {
    log(
      `Warning: OCI cleanup skipped (${inspected.error}); inspect managed containers manually with 'docker ps -a --filter label=bazarr-plus.managed=true'`,
    );
    return emptyResult(null, true, [inspected.error]);
  }

  const ownerId = inspected.ownerId;
  const managedFilter = `label=${MANAGED_LABEL}=true`;
  const ownerFilter = `label=${OWNER_LABEL}=${ownerId}`;
  const errors: string[] = [];

  let selfId: string | null;
  if (opts.selfContainerId !== undefined) {
    selfId = opts.selfContainerId;
  } else {
    const resolved = await resolveSelfBazarrContainerId(installDir, run);
    if (resolved.status === "failed") {
      // Fail closed: never run destructive cleanup when self-ID resolution fails.
      log(`Warning: OCI cleanup aborted (${resolved.error})`);
      return emptyResult(ownerId, true, [resolved.error]);
    }
    selfId = resolved.status === "found" ? resolved.id : null;
  }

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
      if (!FULL_HEX_ID_RE.test(fullId)) {
        const msg = `docker inspect did not return a full 64-char container ID for ${id}`;
        errors.push(msg);
        log(`Warning: ${msg}`);
        continue;
      }
      if (isSelfContainer(fullId, selfId)) {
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
      const rm = await run(["docker", "rm", "-f", "-v", fullId], { timeoutMs: 30_000 });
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
      let info: {
        Id?: unknown;
        Labels?: Record<string, unknown>;
        Containers?: Record<string, unknown>;
      };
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
      if (!FULL_HEX_ID_RE.test(fullNetId)) {
        const msg = `docker network inspect did not return a full 64-char network ID for ${netId}`;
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
      const detachErr = await detachSelfFromNetwork(run, fullNetId, info.Containers, selfId);
      if (detachErr) {
        errors.push(detachErr);
        log(`Warning: ${detachErr}`);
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

  const removedVolumes: string[] = [];
  const skippedForeignVolumes: string[] = [];
  if (opts.removeVolumes) {
    const volLs = await run(
      ["docker", "volume", "ls", "-q", "--filter", managedFilter, "--filter", ownerFilter],
      { timeoutMs: 15_000 },
    );
    if (!volLs.ok) {
      const msg = `could not list managed OCI cache volumes: ${volLs.stderr.trim() || `exit ${volLs.code}`}`;
      errors.push(msg);
      log(`Warning: ${msg}`);
    } else {
      const volNames = volLs.stdout
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const volName of volNames) {
        const insp = await run(
          ["docker", "volume", "inspect", "--format", "{{json .}}", volName],
          { timeoutMs: 15_000 },
        );
        if (!insp.ok) {
          if (NOT_FOUND_RE.test(insp.stderr)) continue;
          const msg = `could not inspect managed OCI volume ${volName}: ${insp.stderr.trim() || `exit ${insp.code}`}`;
          errors.push(msg);
          log(`Warning: ${msg}`);
          continue;
        }
        let info: { Name?: unknown; Labels?: Record<string, unknown> };
        try {
          info = JSON.parse(insp.stdout.trim());
        } catch {
          const msg = `could not parse docker volume inspect output for volume ${volName}`;
          errors.push(msg);
          log(`Warning: ${msg}`);
          continue;
        }
        const verifiedName = typeof info?.Name === "string" ? info.Name.trim() : "";
        const labels =
          info?.Labels && typeof info.Labels === "object" ? info.Labels : undefined;
        if (!verifiedName || verifiedName !== volName) {
          const msg = `docker volume inspect name mismatch for ${volName}`;
          errors.push(msg);
          log(`Warning: ${msg}`);
          continue;
        }
        if (!hasOurLabels(labels, ownerId)) {
          continue;
        }
        // Mirror Bazarr+ 2.8.3 oci.py:301-303, 879-887, 2155-2161 & docker_api.py:104-106:
        // require exact untrimmed plugin label, cache role, and canonical volume name.
        const rawPlugin = labels?.[PLUGIN_LABEL];
        const rawRole = labels?.[ROLE_LABEL];
        if (
          typeof rawPlugin !== "string" ||
          !PLUGIN_ID_RE.test(rawPlugin) ||
          rawRole !== ROLE_CACHE
        ) {
          continue;
        }
        const expectedVolName = `bazarr-plus-${ownerId.slice(0, 8)}-${rawPlugin}-cache`;
        if (verifiedName !== expectedVolName) {
          continue;
        }
        const creatorCheck = await checkCreatorOwnership(run, labels, selfId);
        if (creatorCheck.status === "foreign") {
          skippedForeignVolumes.push(verifiedName);
          log(
            `Skipped managed OCI volume ${verifiedName} owned by another active Bazarr+ container (${creatorCheck.creator.slice(0, 12)})`,
          );
          continue;
        }
        if (creatorCheck.status === "error") {
          errors.push(creatorCheck.error);
          log(`Warning: ${creatorCheck.error}`);
          continue;
        }
        const volRm = await run(["docker", "volume", "rm", verifiedName], { timeoutMs: 30_000 });
        if (volRm.ok) {
          removedVolumes.push(verifiedName);
        } else {
          const msg = `could not remove managed OCI volume ${verifiedName}: ${volRm.stderr.trim() || `exit ${volRm.code}`}`;
          errors.push(msg);
          log(`Warning: ${msg}`);
        }
      }
      if (removedVolumes.length > 0) {
        log(`Removed ${removedVolumes.length} Bazarr+ managed OCI cache volume(s)`);
      }
    }
  }

  return {
    ownerId,
    removedContainers,
    removedNetworks,
    removedVolumes,
    skippedForeignContainers,
    skippedForeignNetworks,
    skippedForeignVolumes,
    incomplete: errors.length > 0,
    errors,
  };
}
