import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { exec, type ExecResult } from "../lib/exec.js";

export type LegacyExecFn = (
  cmd: string | string[],
  opts?: { timeoutMs?: number },
) => Promise<ExecResult>;

export interface LegacyTranslatorOwnershipSnapshot {
  ok: boolean;
  projectName: string | null;
  containerIds: string[];
  error?: string;
}

function acceptedWorkingDirs(installDir: string): Set<string> {
  const dirs = new Set<string>([resolve(installDir)]);
  if (existsSync(installDir)) {
    try {
      dirs.add(realpathSync(installDir));
    } catch {
      // Ignore realpath failures; resolved path remains checked.
    }
  }
  return dirs;
}

// Resolve the SINGLE authoritative Compose project name directly from Docker
// Compose (`docker compose -f <file> config --format json`), incorporating
// .env overrides, COMPOSE_PROJECT_NAME, interpolated top-level `name:`, and
// Compose's own directory resolution. Fails closed if Compose cannot resolve it.
export async function resolveComposeProjectName(
  installDir: string,
  execFn: LegacyExecFn = exec,
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  const composeFile = join(installDir, "docker-compose.yml");
  if (!existsSync(composeFile)) {
    return { ok: false, error: `compose file not found at ${composeFile}` };
  }
  const res = await execFn(
    ["docker", "compose", "-f", composeFile, "config", "--format", "json"],
    { timeoutMs: 15_000 },
  );
  if (!res.ok) {
    return {
      ok: false,
      error: res.stderr.trim() || `docker compose config exited with ${res.code}`,
    };
  }
  try {
    const parsed = JSON.parse(res.stdout) as { name?: unknown };
    const name = typeof parsed?.name === "string" ? parsed.name.trim() : "";
    if (!name) {
      return { ok: false, error: "docker compose config output did not contain a project name" };
    }
    return { ok: true, name };
  } catch (err) {
    return {
      ok: false,
      error: `could not parse docker compose config JSON: ${(err as Error).message}`,
    };
  }
}

// Capture containers currently owned by THIS exact Compose project for the
// retired ai-subtitle-translator service. Requires exact Compose project name
// equality (from `docker compose config --format json`), exact service label
// ("ai-subtitle-translator"), and Compose working_dir matching installDir.
export async function captureOwnedLegacyTranslatorContainers(
  installDir: string,
  execFn: LegacyExecFn = exec,
): Promise<LegacyTranslatorOwnershipSnapshot> {
  const proj = await resolveComposeProjectName(installDir, execFn);
  if (!proj.ok) {
    return {
      ok: false,
      projectName: null,
      containerIds: [],
      error: proj.error,
    };
  }

  const res = await execFn(
    [
      "docker",
      "ps",
      "-a",
      "--no-trunc",
      "--filter",
      `label=com.docker.compose.project=${proj.name}`,
      "--filter",
      "label=com.docker.compose.service=ai-subtitle-translator",
      "--format",
      '{{.ID}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}\t{{.Label "com.docker.compose.project.working_dir"}}',
    ],
    { timeoutMs: 15_000 },
  );
  if (!res.ok) {
    return {
      ok: false,
      projectName: proj.name,
      containerIds: [],
      error: res.stderr.trim() || `docker ps exited with ${res.code}`,
    };
  }

  const allowedDirs = acceptedWorkingDirs(installDir);
  const containerIds: string[] = [];
  for (const rawLine of res.stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 4) continue;
    const [id, project, service, workingDir] = parts.map((p) => p.trim());
    if (
      !id ||
      project !== proj.name ||
      service !== "ai-subtitle-translator" ||
      !workingDir
    ) {
      continue;
    }
    const matchesDir =
      allowedDirs.has(workingDir) || allowedDirs.has(resolve(workingDir));
    if (matchesDir) {
      containerIds.push(id);
    }
  }
  return { ok: true, projectName: proj.name, containerIds };
}

// Verify after `docker compose up -d --remove-orphans` that every captured
// legacy translator container ID was actually removed AND no container for
// this exact Compose project's ai-subtitle-translator service remains.
export async function verifyLegacyTranslatorContainersRemoved(
  installDir: string,
  capturedIds: string[],
  execFn: LegacyExecFn = exec,
): Promise<boolean> {
  if (capturedIds.length === 0) return false;

  const after = await captureOwnedLegacyTranslatorContainers(installDir, execFn);
  if (!after.ok || after.containerIds.length > 0) {
    return false;
  }

  for (const id of capturedIds) {
    const check = await execFn(
      ["docker", "ps", "-a", "-q", "--no-trunc", "--filter", `id=${id}`],
      { timeoutMs: 15_000 },
    );
    if (!check.ok || check.stdout.trim().length > 0) {
      return false;
    }
  }

  return true;
}

// Inspect the bazarr container's StartedAt timestamp (ms since epoch) if available.
export async function getBazarrContainerStartedAtMs(
  installDir: string,
  execFn: LegacyExecFn = exec,
): Promise<number | null> {
  const composeFile = join(installDir, "docker-compose.yml");
  const cidRes = await execFn(
    ["docker", "compose", "-f", composeFile, "ps", "-q", "bazarr"],
    { timeoutMs: 15_000 },
  );
  const cid = cidRes.ok ? cidRes.stdout.trim() : "";
  if (!cid) return null;
  const inspectRes = await execFn(
    ["docker", "inspect", "--format", "{{.State.StartedAt}}", cid],
    { timeoutMs: 15_000 },
  );
  if (!inspectRes.ok) return null;
  const parsed = Date.parse(inspectRes.stdout.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

// Bazarr+'s LegacyDrain watcher checks at boot and then every 5 minutes
// (WATCH_SECONDS = 300). Only treat an uninterrupted "none" window as final
// when Bazarr+ started at or after sidecar removal OR >5.5 minutes have passed.
const LEGACY_DRAIN_WATCH_CLEAR_MS = 330_000;
const STRICT_ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export function isValidIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    STRICT_ISO_DATETIME_RE.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

export async function canClearLegacyConfirmOnNone(
  installDir: string,
  removedAtIso: string | undefined,
  nowMs: number,
  execFn: LegacyExecFn = exec,
): Promise<boolean> {
  if (!isValidIsoTimestamp(removedAtIso)) return false;
  const removedAtMs = Date.parse(removedAtIso);
  if (nowMs - removedAtMs >= LEGACY_DRAIN_WATCH_CLEAR_MS) return true;
  const startedAtMs = await getBazarrContainerStartedAtMs(installDir, execFn);
  return startedAtMs !== null && startedAtMs >= removedAtMs;
}
