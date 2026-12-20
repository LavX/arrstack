import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import {
  captureOwnedLegacyTranslatorContainers,
  normalizeComposeProjectName,
  resolveExpectedComposeProjects,
  verifyLegacyTranslatorContainersRemoved,
  type LegacyExecFn,
} from "../../src/wiring/bazarr-legacy.js";

describe("legacy translator container ownership verification", () => {
  let dir = "";
  const origEnv = process.env.COMPOSE_PROJECT_NAME;

  afterEach(() => {
    if (origEnv === undefined) {
      delete process.env.COMPOSE_PROJECT_NAME;
    } else {
      process.env.COMPOSE_PROJECT_NAME = origEnv;
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  test("captures only ai-subtitle-translator containers matching BOTH exact Compose project name AND working_dir", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-legacy-"));
    const expectedProj = normalizeComposeProjectName(basename(dir));
    const execFn: LegacyExecFn = async () => ({
      ok: true,
      code: 0,
      stdout: [
        `owned123\t${expectedProj}\tai-subtitle-translator\t${dir}`,
        // Foreign Compose project sharing the exact same working directory must be rejected.
        `foreign999\tforeign\tai-subtitle-translator\t${dir}`,
        `other456\t${expectedProj}\tai-subtitle-translator\t/srv/other-stack`,
        `noproj789\t\tai-subtitle-translator\t${dir}`,
        `wrongsvc\t${expectedProj}\tbazarr\t${dir}`,
      ].join("\n"),
      stderr: "",
    });

    const snap = await captureOwnedLegacyTranslatorContainers(dir, execFn);
    expect(snap).toEqual({ ok: true, containerIds: ["owned123"] });
  });

  test("honors top-level name: in docker-compose.yml and COMPOSE_PROJECT_NAME", () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-legacy-"));
    writeFileSync(join(dir, "docker-compose.yml"), "name: Custom_Stack\nservices: {}\n");
    expect([...resolveExpectedComposeProjects(dir)]).toEqual(["custom_stack"]);

    process.env.COMPOSE_PROJECT_NAME = "Env-Override!";
    expect([...resolveExpectedComposeProjects(dir)]).toEqual(["env-override"]);
  });

  test("returns ok=false when docker ps fails", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-legacy-"));
    const execFn: LegacyExecFn = async () => ({
      ok: false,
      code: 1,
      stdout: "",
      stderr: "permission denied",
    });

    const snap = await captureOwnedLegacyTranslatorContainers(dir, execFn);
    expect(snap.ok).toBe(false);
    expect(snap.containerIds).toEqual([]);
    expect(snap.error).toContain("permission denied");
  });

  test("verifyLegacyTranslatorContainersRemoved requires every captured ID to be gone", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-legacy-"));

    const goneExec: LegacyExecFn = async () => ({ ok: true, code: 0, stdout: "", stderr: "" });
    expect(await verifyLegacyTranslatorContainersRemoved(dir, ["owned123"], goneExec)).toBe(true);

    const stillThereExec: LegacyExecFn = async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("id=owned123")) {
        return { ok: true, code: 0, stdout: "owned123\n", stderr: "" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };
    expect(await verifyLegacyTranslatorContainersRemoved(dir, ["owned123"], stillThereExec)).toBe(
      false,
    );

    expect(await verifyLegacyTranslatorContainersRemoved(dir, [], goneExec)).toBe(false);
  });
});
