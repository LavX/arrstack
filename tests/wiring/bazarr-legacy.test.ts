import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  captureOwnedLegacyTranslatorContainers,
  verifyLegacyTranslatorContainersRemoved,
  type LegacyExecFn,
} from "../../src/wiring/bazarr-legacy.js";

describe("legacy translator container ownership verification", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  test("captures only ai-subtitle-translator containers whose Compose project and working_dir match installDir", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-legacy-"));
    const execFn: LegacyExecFn = async () => ({
      ok: true,
      code: 0,
      stdout: [
        `owned123\tarrstack\tai-subtitle-translator\t${dir}`,
        "other456\totherstack\tai-subtitle-translator\t/srv/other-stack",
        `noproj789\t\tai-subtitle-translator\t${dir}`,
        `wrongsvc\tarrstack\tbazarr\t${dir}`,
      ].join("\n"),
      stderr: "",
    });

    const snap = await captureOwnedLegacyTranslatorContainers(dir, execFn);
    expect(snap).toEqual({ ok: true, containerIds: ["owned123"] });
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

    // Removed cleanly.
    const goneExec: LegacyExecFn = async () => ({ ok: true, code: 0, stdout: "", stderr: "" });
    expect(await verifyLegacyTranslatorContainersRemoved(dir, ["owned123"], goneExec)).toBe(true);

    // Still present by ID.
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

    // Empty captured list never proves removal.
    expect(await verifyLegacyTranslatorContainersRemoved(dir, [], goneExec)).toBe(false);
  });
});
