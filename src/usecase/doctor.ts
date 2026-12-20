import { existsSync } from "node:fs";
import { join } from "node:path";
import { readStateOrExplain } from "../state/store.js";
import type { State } from "../state/schema.js";
import { runPreflight, type CheckResult } from "../platform/preflight.js";
import { exec } from "../lib/exec.js";
import { readRegularFileNoFollow } from "../lib/fs.js";
import { shellQuote } from "../lib/shell.js";
import { getServicesByIds } from "../catalog/index.js";
import { readExistingBazarrApiKey } from "../renderer/bazarr-config.js";
import { findLegacyTranslatorNotice } from "../wiring/bazarr.js";

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";

function pass(label: string, msg: string) {
  console.log(`  ${GREEN}✓${RESET} ${label}: ${msg}`);
}

function fail(label: string, msg: string, hint?: string) {
  console.log(`  ${RED}✗${RESET} ${label}: ${msg}`);
  if (hint) {
    console.log(`    ${YELLOW}→ ${hint}${RESET}`);
  }
}

function warn(label: string, msg: string) {
  console.log(`  ${YELLOW}⚠${RESET} ${label}: ${msg}`);
}

export type CheckOutcome = "pass" | "warn" | "fail";

// A passing check passes; a failing but non-blocking check (e.g. the root-user
// advisory) is only a warning and must NOT fail doctor; a failing blocking
// check is a hard failure.
export function classifyCheck(check: CheckResult): CheckOutcome {
  if (check.ok) return "pass";
  return check.blocking ? "fail" : "warn";
}

function section(title: string) {
  console.log(`\n${BOLD}${title}${RESET}`);
}

interface ContainerStatus {
  Service: string;
  State: string;
  Health?: string;
}

async function getContainerStatuses(composeFile: string): Promise<ContainerStatus[]> {
  const result = await exec(["docker", "compose", "-f", composeFile, "ps", "--format", "json"], {
    timeoutMs: 15_000,
  });
  if (!result.ok) return [];

  // docker compose ps --format json emits one JSON object per line
  const lines = result.stdout.split("\n").filter((l) => l.trim().startsWith("{"));
  const statuses: ContainerStatus[] = [];
  for (const line of lines) {
    try {
      statuses.push(JSON.parse(line) as ContainerStatus);
    } catch {
      // skip malformed lines
    }
  }
  return statuses;
}

export function isInstallIncomplete(
  state: Pick<State, "install_started_at" | "install_completed_at" | "install_in_progress">,
): boolean {
  if (state.install_in_progress === true) return true;
  if (!state.install_completed_at) return true;
  // When install_in_progress is explicitly false (set by final Step 15 write),
  // trust it even if the wall clock stepped backwards during the install.
  if (state.install_in_progress === false) return false;
  if (!state.install_started_at) return false;
  const startedMs = Date.parse(state.install_started_at);
  const completedMs = Date.parse(state.install_completed_at);
  return Number.isFinite(startedMs) && Number.isFinite(completedMs) && startedMs > completedMs;
}

export async function runDoctor(installDir: string): Promise<void> {
  const state = readStateOrExplain(installDir);
  if (!state) {
    throw new Error(`No state.json found in ${installDir}. Run 'arrstack install' first.`);
  }

  let allOk = true;

  // A failed install or interrupted reconfigure writes state.json before the
  // docker steps (with install_in_progress: true and a fresh install_started_at)
  // and never reaches the final state write. Surface that here.
  if (isInstallIncomplete(state)) {
    section("Install state");
    allOk = false;
    const reason = !state.install_completed_at
      ? "state.json has no install_completed_at timestamp"
      : state.install_in_progress
        ? `reconfigure started (${state.install_started_at ?? "unknown"}) did not complete`
        : `reconfigure started (${state.install_started_at}) after last completion (${state.install_completed_at})`;
    fail(
      "Install incomplete",
      reason,
      `Run: arrstack install --resume --install-dir ${shellQuote(installDir)} to finish service wiring (arr logins, Jellyfin setup)`,
    );
  }

  // --- Preflight checks ---
  section("System checks");
  // Post-install: skip 80/443-free checks. Our own Caddy is supposed to be
  // holding them. Container status + HTTP health below surface the real
  // "is Caddy up?" answer.
  const preflightResults = await runPreflight(state.storage_root, {
    skipPortChecks: true,
  });
  for (const check of preflightResults) {
    const outcome = classifyCheck(check);
    if (outcome === "pass") {
      pass(check.name, check.message);
    } else if (outcome === "warn") {
      // Advisory only (e.g. running as root): surface it but don't flip doctor
      // to a failing exit, since checkNotRoot() marks it blocking: false.
      warn(check.name, check.message);
    } else {
      allOk = false;
      const hint = remediationHint(check);
      fail(check.name, check.message, hint);
    }
  }

  // --- Container status ---
  section("Container status");
  const composeFile = join(installDir, "docker-compose.yml");
  const containerStatuses = await getContainerStatuses(composeFile);

  const services = getServicesByIds(state.services_enabled);

  for (const svc of services) {
    const cs = containerStatuses.find(
      (c) => c.Service === svc.id || c.Service.endsWith(`-${svc.id}`)
    );
    if (!cs) {
      allOk = false;
      fail(
        svc.name,
        "container not found",
        `Run: docker compose -f ${shellQuote(composeFile)} up -d ${svc.id}`,
      );
      continue;
    }

    const running = cs.State === "running";
    const unhealthy = cs.Health === "unhealthy";
    const healthLabel = cs.Health ? ` (health: ${cs.Health})` : "";
    if (running && !unhealthy) {
      pass(svc.name, `running${healthLabel}`);
    } else {
      allOk = false;
      fail(
        svc.name,
        `state: ${cs.State}${healthLabel}`,
        `Run: docker compose -f ${shellQuote(composeFile)} logs ${svc.id}`
      );
    }
  }

  // --- HTTP health endpoints ---
  const httpServices = services.filter((s) => s.health?.type === "http");
  if (httpServices.length > 0) {
    section("HTTP health checks");
    await Promise.all(
      httpServices.map(async (svc) => {
        const health = svc.health!;
        const url = `http://localhost:${health.port}${health.path ?? "/"}`;
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
          // Many arr apps return 4xx before auth, but responding means the
          // process is up. We treat any response (including 4xx) as healthy.
          const statusOk = res.ok || res.status < 500;
          if (statusOk) {
            pass(svc.name, `${url} → ${res.status}`);
          } else {
            allOk = false;
            fail(
              svc.name,
              `${url} → ${res.status}`,
              `Check logs: arrstack logs ${svc.id} --install-dir ${shellQuote(installDir)}`,
            );
          }
        } catch (err: any) {
          allOk = false;
          fail(
            svc.name,
            `${url} unreachable: ${err.message}`,
            `Check logs: arrstack logs ${svc.id} --install-dir ${shellQuote(installDir)}`,
          );
        }
      })
    );
  }

  // --- Bazarr+ runtime checks (OCI proxy + legacy migration notice) ---
  if (state.services_enabled.includes("bazarr")) {
    const checkOci = Boolean(state.bazarr_managed_containers);
    const bazarrConfigPath = join(installDir, "config", "bazarr", "config", "config.yaml");
    let liveBazarrApiKey: string | undefined;
    let bazarrConfigReadError: string | undefined;
    try {
      const yaml = readRegularFileNoFollow(installDir, bazarrConfigPath);
      if (yaml !== null) {
        liveBazarrApiKey = readExistingBazarrApiKey(yaml);
      }
    } catch (err: any) {
      bazarrConfigReadError = err?.message ?? String(err);
    }
    const bazarrApiKey = liveBazarrApiKey ?? state.api_keys["bazarr"];
    if (checkOci || bazarrApiKey || bazarrConfigReadError) {
      section("Bazarr+ runtime");
    }
    if (bazarrConfigReadError) {
      warn(
        "Bazarr+ config",
        `could not read ${bazarrConfigPath} (${bazarrConfigReadError}); falling back to stored API key`,
      );
    }
    if (checkOci) {
      const ping = await exec(
        [
          "docker", "compose", "-f", composeFile, "exec", "-T", "bazarr",
          "curl", "-fsS", "-m", "5", "http://bazarr-docker-proxy:2375/_ping",
        ],
        { timeoutMs: 10_000 },
      );
      if (ping.ok && ping.stdout.trim() === "OK") {
        pass("Docker OCI proxy", "bazarr -> bazarr-docker-proxy:2375/_ping OK");
      } else {
        allOk = false;
        fail(
          "Docker OCI proxy",
          `bazarr cannot reach bazarr-docker-proxy:2375/_ping (${ping.stderr.trim() || "no response"})`,
          `Check logs: arrstack logs bazarr-docker-proxy --install-dir ${shellQuote(installDir)}`,
        );
      }
    }
    if (bazarrApiKey) {
      try {
        const notice = await findLegacyTranslatorNotice("http://localhost:6767", bazarrApiKey);
        if (notice) {
          const guidance = state.bazarr_legacy_translator_confirm_pending
            ? `run 'arrstack update --install-dir ${shellQuote(installDir)}' to retry confirmation, or confirm in the Bazarr+ UI`
            : "verify any external translator is stopped and confirm in the Bazarr+ UI";
          warn(
            "AI translation migration",
            `Bazarr+ is waiting for confirmation that the old ai-subtitle-translator sidecar stopped (${guidance})`,
          );
        }
      } catch (err) {
        warn(
          "AI translation migration",
          `could not inspect Bazarr+ announcements (${(err as Error).message})`,
        );
      }
    }
  }

  console.log("");
  if (allOk) {
    console.log(`${GREEN}All checks passed.${RESET}`);
  } else {
    console.log(`${RED}Some checks failed. Review the items above.${RESET}`);
    process.exitCode = 1;
  }
}

function remediationHint(check: CheckResult): string | undefined {
  const name = check.name.toLowerCase();
  if (name.includes("docker installed")) {
    return "Install Docker: https://docs.docker.com/engine/install/";
  }
  if (name.includes("docker running")) {
    return "Start Docker: sudo systemctl start docker";
  }
  if (name.includes("compose")) {
    return "Install Docker Compose v2: https://docs.docker.com/compose/install/";
  }
  if (name.includes("disk space")) {
    return "Free up disk space or point storage_root to a larger volume.";
  }
  if (name.includes("port")) {
    const match = check.name.match(/\d+/);
    if (match) {
      return `Find the process using port ${match[0]}: sudo ss -tlnp | grep :${match[0]}`;
    }
  }
  return undefined;
}
