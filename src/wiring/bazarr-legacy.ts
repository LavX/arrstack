import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import YAML from "yaml";
import { exec, type ExecResult } from "../lib/exec.js";

export type LegacyExecFn = (
  cmd: string | string[],
  opts?: { timeoutMs?: number },
) => Promise<ExecResult>;

export interface LegacyTranslatorOwnershipSnapshot {
  ok: boolean;
  containerIds: string[];
  error?: string;
}

// Match Docker Compose's NormalizeName rule: lowercase, strip non-[a-z0-9_-],
// strip leading non-[a-z0-9].
export function normalizeComposeProjectName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/^[^a-z0-9]+/, "");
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

// Resolve the exact Compose project name(s) that `docker compose -f <installDir>/docker-compose.yml`
// operates under:
// 1. COMPOSE_PROJECT_NAME env var if set
// 2. top-level `name:` in docker-compose.yml if present
// 3. normalized basename of installDir (and its realpath if symlinked)
export function resolveExpectedComposeProjects(installDir: string): Set<string> {
  const envName = process.env.COMPOSE_PROJECT_NAME?.trim();
  if (envName) {
    const normalized = normalizeComposeProjectName(envName);
    return normalized ? new Set([normalized]) : new Set();
  }

  const composePath = join(installDir, "docker-compose.yml");
  if (existsSync(composePath)) {
    try {
      const parsed = YAML.parse(readFileSync(composePath, "utf-8")) as { name?: unknown } | null;
      if (typeof parsed?.name === "string" && parsed.name.trim()) {
        const normalized = normalizeComposeProjectName(parsed.name);
        if (normalized) return new Set([normalized]);
      }
    } catch {
      // Fall back to directory-derived name if compose YAML cannot be parsed.
    }
  }

  const names = new Set<string>();
  for (const dir of acceptedWorkingDirs(installDir)) {
    const normalized = normalizeComposeProjectName(basename(dir));
    if (normalized) names.add(normalized);
  }
  return names;
}

// Capture containers currently owned by THIS Compose project for the retired
// ai-subtitle-translator service. Requires non-empty container ID, exact
// Compose project name match, exact service label ("ai-subtitle-translator"),
// and Compose project working_dir matching this installDir.
export async function captureOwnedLegacyTranslatorContainers(
  installDir: string,
  execFn: LegacyExecFn = exec,
): Promise<LegacyTranslatorOwnershipSnapshot> {
  const expectedProjects = resolveExpectedComposeProjects(installDir);
  if (expectedProjects.size === 0) {
    return {
      ok: false,
      containerIds: [],
      error: `could not determine Compose project name for ${installDir}`,
    };
  }

  const res = await execFn(
    [
      "docker",
      "ps",
      "-a",
      "--no-trunc",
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
      !expectedProjects.has(project) ||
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
  return { ok: true, containerIds };
}

// Verify after `docker compose up -d --remove-orphans` that every captured
// legacy translator container ID was actually removed AND no container for
// this Compose project's ai-subtitle-translator service remains.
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
