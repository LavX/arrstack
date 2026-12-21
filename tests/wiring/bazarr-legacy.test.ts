import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  canClearLegacyConfirmOnNone,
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

  test("canClearLegacyConfirmOnNone enforces 330s boundary, StartedAt >= removedAt, and fails closed without a valid timestamp", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-legacy-"));
    const removedAtIso = "2026-12-20T12:00:00.000Z";
    const removedAtMs = Date.parse(removedAtIso);

    // Missing or unparsable timestamp fails closed (never clears immediately).
    let inspectCalls = 0;
    const trackingExec: LegacyExecFn = async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      inspectCalls += 1;
      if (argv.includes("ps") && argv.includes("bazarr")) {
        return { ok: true, code: 0, stdout: "bz-cid\n", stderr: "" };
      }
      return { ok: true, code: 0, stdout: "2026-12-20T11:55:00.000Z\n", stderr: "" };
    };
    expect(await canClearLegacyConfirmOnNone(dir, undefined, removedAtMs + 600_000, trackingExec)).toBe(false);
    expect(await canClearLegacyConfirmOnNone(dir, "not-a-date", removedAtMs + 600_000, trackingExec)).toBe(false);
    // Parseable non-ISO strings and invalid calendar dates must fail closed!
    expect(await canClearLegacyConfirmOnNone(dir, "0", removedAtMs + 600_000, trackingExec)).toBe(false);
    expect(await canClearLegacyConfirmOnNone(dir, "2025", removedAtMs + 600_000, trackingExec)).toBe(false);
    expect(await canClearLegacyConfirmOnNone(dir, "1/1/1970", removedAtMs + 600_000, trackingExec)).toBe(false);
    expect(await canClearLegacyConfirmOnNone(dir, "2025-02-31T00:00:00Z", removedAtMs + 600_000, trackingExec)).toBe(false);
    expect(inspectCalls).toBe(0);

    // Offset-qualified ISO datetime is accepted by the shared Zod validator.
    expect(
      await canClearLegacyConfirmOnNone(dir, "2026-12-20T14:00:00+02:00", removedAtMs + 330_000, trackingExec),
    ).toBe(true);

    // 329,999 ms elapsed with StartedAt before removal -> keeps pending.
    expect(await canClearLegacyConfirmOnNone(dir, removedAtIso, removedAtMs + 329_999, trackingExec)).toBe(false);
    expect(inspectCalls).toBe(2);

    // 330,000 ms elapsed -> clears WITHOUT invoking docker inspect!
    inspectCalls = 0;
    expect(await canClearLegacyConfirmOnNone(dir, removedAtIso, removedAtMs + 330_000, trackingExec)).toBe(true);
    expect(inspectCalls).toBe(0);

    // StartedAt >= removedAt before 330s -> clears.
    const newerExec: LegacyExecFn = async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("ps") && argv.includes("bazarr")) {
        return { ok: true, code: 0, stdout: "bz-cid\n", stderr: "" };
      }
      return { ok: true, code: 0, stdout: "2026-12-20T12:00:01.000Z\n", stderr: "" };
    };
    expect(await canClearLegacyConfirmOnNone(dir, removedAtIso, removedAtMs + 10_000, newerExec)).toBe(true);
  });
});
