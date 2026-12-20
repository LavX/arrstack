import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  captureOwnedLegacyTranslatorContainers,
  resolveComposeProjectName,
  verifyLegacyTranslatorContainersRemoved,
  type LegacyExecFn,
} from "../../src/wiring/bazarr-legacy.js";

describe("legacy translator container ownership verification", () => {
  let dir = "";

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  test("resolves the single exact Compose project name via docker compose config --format json and fails closed on errors", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-legacy-"));
    writeFileSync(join(dir, "docker-compose.yml"), "services: {}\n");

    const okExec: LegacyExecFn = async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "my-exact-stack" }), stderr: "" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };
    expect(await resolveComposeProjectName(dir, okExec)).toEqual({
      ok: true,
      name: "my-exact-stack",
    });

    const failExec: LegacyExecFn = async () => ({
      ok: false,
      code: 1,
      stdout: "",
      stderr: "compose invalid",
    });
    const failed = await resolveComposeProjectName(dir, failExec);
    expect(failed.ok).toBe(false);
  });

  test("captures only ai-subtitle-translator containers matching BOTH exact Compose project name AND working_dir", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-legacy-"));
    writeFileSync(join(dir, "docker-compose.yml"), "services: {}\n");

    const execFn: LegacyExecFn = async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      return {
        ok: true,
        code: 0,
        stdout: [
          `owned123\tarrstack\tai-subtitle-translator\t${dir}`,
          // Foreign Compose project sharing the exact same working directory must be rejected.
          `foreign999\tforeign\tai-subtitle-translator\t${dir}`,
          "other456\tarrstack\tai-subtitle-translator\t/srv/other-stack",
          `noproj789\t\tai-subtitle-translator\t${dir}`,
          `wrongsvc\tarrstack\tbazarr\t${dir}`,
        ].join("\n"),
        stderr: "",
      };
    };

    const snap = await captureOwnedLegacyTranslatorContainers(dir, execFn);
    expect(snap).toEqual({ ok: true, projectName: "arrstack", containerIds: ["owned123"] });
  });

  test("returns ok=false when docker ps fails", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-legacy-"));
    writeFileSync(join(dir, "docker-compose.yml"), "services: {}\n");

    const execFn: LegacyExecFn = async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      return { ok: false, code: 1, stdout: "", stderr: "permission denied" };
    };

    const snap = await captureOwnedLegacyTranslatorContainers(dir, execFn);
    expect(snap.ok).toBe(false);
    expect(snap.containerIds).toEqual([]);
    expect(snap.error).toContain("permission denied");
  });

  test("verifyLegacyTranslatorContainersRemoved requires every captured ID to be gone", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-legacy-"));
    writeFileSync(join(dir, "docker-compose.yml"), "services: {}\n");

    const goneExec: LegacyExecFn = async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };
    expect(await verifyLegacyTranslatorContainersRemoved(dir, ["owned123"], goneExec)).toBe(true);

    const stillThereExec: LegacyExecFn = async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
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
