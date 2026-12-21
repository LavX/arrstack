import { describe, test, expect, afterEach } from "bun:test";
import { spawnSync as childSpawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  cleanupBazarrManagedOci,
  inspectBazarrOciOwnerId,
  readBazarrOciOwnerId,
  type ExecFn,
} from "../../src/wiring/bazarr-oci.js";

const OWNER_ID = "deadbeef01234567";
const SELF_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const FOREIGN_CREATOR_ID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const GONE_CREATOR_ID = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const ERR_CREATOR_ID = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
const OTHER_ENDPOINT_ID = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const CTR_OURS = "1111111111111111111111111111111111111111111111111111111111111111";
const CTR_GONE_CREATOR = "2222222222222222222222222222222222222222222222222222222222222222";
const CTR_FOREIGN = "3333333333333333333333333333333333333333333333333333333333333333";
const CTR_ERR_CREATOR = "4444444444444444444444444444444444444444444444444444444444444444";
const NET_OURS = "5555555555555555555555555555555555555555555555555555555555555555";
const NET_FOREIGN = "6666666666666666666666666666666666666666666666666666666666666666";
const VOL_OURS = "bazarr-plus-deadbeef-whisper-cache";
const VOL_FOREIGN = "bazarr-plus-deadbeef-other-cache";
const VOL_BAD_NAME = "custom-not-bazarr-cache";
const VOL_BAD_ROLE = "bazarr-plus-deadbeef-badrole-cache";
const VOL_BAD_PLUGIN = "bazarr-plus-deadbeef-badplugin-cache";
const VOL_WS_PLUGIN = "bazarr-plus-deadbeef-wsplugin-cache";
const VOL_WS_ROLE = "bazarr-plus-deadbeef-wsrole-cache";

describe("cleanupBazarrManagedOci", () => {
  let dir = "";

  afterEach(() => {
    if (dir) {
      try { chmodSync(join(dir, "config", "bazarr", "provider_hub", "oci_owner_id"), 0o600); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
      dir = "";
    }
  });

  test("returns clean no-op when oci_owner_id does not exist", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-oci-"));
    const calls: Array<string | string[]> = [];
    const execFn: ExecFn = async (cmd) => {
      calls.push(cmd);
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };

    const res = await cleanupBazarrManagedOci(dir, { execFn });
    expect(res).toEqual({
      ownerId: null,
      removedContainers: [],
      removedNetworks: [],
      removedVolumes: [],
      skippedForeignContainers: [],
      skippedForeignNetworks: [],
      skippedForeignVolumes: [],
      incomplete: false,
      errors: [],
    });
    expect(calls).toHaveLength(0);
  });

  test("enforces exact 16 lowercase ASCII hex oci_owner_id contract (rejecting BOM & Unicode whitespace) with zero Docker calls", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-oci-"));
    const hubDir = join(dir, "config", "bazarr", "provider_hub");
    mkdirSync(hubDir, { recursive: true });

    const invalidInputs: Array<string | Buffer> = [
      "bad owner; id!\n",
      "deadbeef1234\n",
      "DEADBEEF01234567\n",
      "owner-abc1234567\n",
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${OWNER_ID}\n`, "ascii")]),
      `\u00a0${OWNER_ID}\n`,
    ];

    for (const invalid of invalidInputs) {
      writeFileSync(join(hubDir, "oci_owner_id"), invalid);
      expect(inspectBazarrOciOwnerId(dir).status).toBe("malformed");
      const calls: Array<string | string[]> = [];
      const logs: string[] = [];
      const execFn: ExecFn = async (cmd) => {
        calls.push(cmd);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      };
      const res = await cleanupBazarrManagedOci(dir, { execFn, log: (m) => logs.push(m) });
      expect(res.incomplete).toBe(true);
      expect(res.errors).toHaveLength(1);
      expect(logs.some((m) => m.includes("OCI cleanup skipped"))).toBe(true);
      expect(calls).toHaveLength(0);
    }

    // Symlinked config/bazarr pointing at an external dir with a valid owner ID,
    // symlinked oci_owner_id file, and directory named oci_owner_id MUST all be
    // rejected BEFORE making any Docker calls!
    const symRoot = mkdtempSync(join(tmpdir(), "arrstack-oci-sym-"));
    try {
      const extDir = join(symRoot, "external");
      mkdirSync(join(extDir, "provider_hub"), { recursive: true });
      writeFileSync(join(extDir, "provider_hub", "oci_owner_id"), `${OWNER_ID}\n`);

      const symBazarrDir = join(symRoot, "stack-sym-dir");
      mkdirSync(join(symBazarrDir, "config"), { recursive: true });
      symlinkSync(extDir, join(symBazarrDir, "config", "bazarr"));
      const symCalls: Array<string | string[]> = [];
      const symRes = await cleanupBazarrManagedOci(symBazarrDir, {
        execFn: async (cmd) => {
          symCalls.push(cmd);
          return { ok: true, code: 0, stdout: `${CTR_OURS}\n`, stderr: "" };
        },
      });
      expect(symRes.incomplete).toBe(true);
      expect(symCalls).toHaveLength(0);

      const symFileDir = join(symRoot, "stack-sym-file");
      mkdirSync(join(symFileDir, "config", "bazarr", "provider_hub"), { recursive: true });
      symlinkSync(
        join(extDir, "provider_hub", "oci_owner_id"),
        join(symFileDir, "config", "bazarr", "provider_hub", "oci_owner_id"),
      );
      const symFileRes = await cleanupBazarrManagedOci(symFileDir, {
        execFn: async (cmd) => {
          symCalls.push(cmd);
          return { ok: true, code: 0, stdout: `${CTR_OURS}\n`, stderr: "" };
        },
      });
      expect(symFileRes.incomplete).toBe(true);
      expect(symCalls).toHaveLength(0);

      const dirAsFile = join(symRoot, "stack-dir-as-file");
      mkdirSync(join(dirAsFile, "config", "bazarr", "provider_hub", "oci_owner_id"), { recursive: true });
      const dirAsFileRes = await cleanupBazarrManagedOci(dirAsFile, {
        execFn: async (cmd) => {
          symCalls.push(cmd);
          return { ok: true, code: 0, stdout: `${CTR_OURS}\n`, stderr: "" };
        },
      });
      expect(dirAsFileRes.incomplete).toBe(true);
      expect(symCalls).toHaveLength(0);
    } finally {
      rmSync(symRoot, { recursive: true, force: true });
    }
  });

  test("re-inspects ownership, enforces creator protection, detaches only self from managed network, cleans volumes on removeVolumes, and skips self & foreign creators", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-oci-"));
    const hubDir = join(dir, "config", "bazarr", "provider_hub");
    mkdirSync(hubDir, { recursive: true });
    writeFileSync(join(hubDir, "oci_owner_id"), `${OWNER_ID}\n`);
    writeFileSync(join(dir, "docker-compose.yml"), "services:\n  bazarr:\n    image: x\n");

    expect(readBazarrOciOwnerId(dir)).toBe(OWNER_ID);

    const removedCtrs: string[] = [];
    const disconnected: Array<[string, string]> = [];
    const removedNets: string[] = [];
    const removedVols: string[] = [];
    const execFn: ExecFn = async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv[1] === "compose" && argv.includes("bazarr")) {
        return { ok: true, code: 0, stdout: `${SELF_ID}\n`, stderr: "" };
      }
      if (argv[1] === "ps") {
        return {
          ok: true,
          code: 0,
          stdout: [CTR_OURS, CTR_GONE_CREATOR, CTR_FOREIGN, CTR_ERR_CREATOR, SELF_ID].join("\n") + "\n",
          stderr: "",
        };
      }
      if (argv[1] === "inspect" && argv.includes("{{json .}}")) {
        const target = argv[argv.length - 1];
        const byId: Record<string, object> = {
          [CTR_OURS]: {
            Id: CTR_OURS,
            Config: {
              Labels: {
                "bazarr-plus.managed": "true",
                "bazarr-plus.owner": OWNER_ID,
                "bazarr-plus.creator": SELF_ID,
              },
            },
          },
          [CTR_GONE_CREATOR]: {
            Id: CTR_GONE_CREATOR,
            Config: {
              Labels: {
                "bazarr-plus.managed": "true",
                "bazarr-plus.owner": OWNER_ID,
                "bazarr-plus.creator": GONE_CREATOR_ID,
              },
            },
          },
          [CTR_FOREIGN]: {
            Id: CTR_FOREIGN,
            Config: {
              Labels: {
                "bazarr-plus.managed": "true",
                "bazarr-plus.owner": OWNER_ID,
                "bazarr-plus.creator": FOREIGN_CREATOR_ID,
              },
            },
          },
          [CTR_ERR_CREATOR]: {
            Id: CTR_ERR_CREATOR,
            Config: {
              Labels: {
                "bazarr-plus.managed": "true",
                "bazarr-plus.owner": OWNER_ID,
                "bazarr-plus.creator": ERR_CREATOR_ID,
              },
            },
          },
          [SELF_ID]: {
            Id: SELF_ID,
            Config: {
              Labels: {
                "bazarr-plus.managed": "true",
                "bazarr-plus.owner": OWNER_ID,
              },
            },
          },
        };
        return { ok: true, code: 0, stdout: JSON.stringify(byId[target]), stderr: "" };
      }
      if (argv[1] === "inspect" && argv.includes("{{.Id}}")) {
        const creator = argv[argv.length - 1];
        if (creator === FOREIGN_CREATOR_ID) {
          return { ok: true, code: 0, stdout: `${FOREIGN_CREATOR_ID}\n`, stderr: "" };
        }
        if (creator === GONE_CREATOR_ID) {
          return { ok: false, code: 1, stdout: "", stderr: `Error: No such object: ${creator}` };
        }
        return { ok: false, code: 1, stdout: "", stderr: "permission denied contacting daemon" };
      }
      if (argv[1] === "rm") {
        expect(argv.slice(0, 4)).toEqual(["docker", "rm", "-f", "-v"]);
        removedCtrs.push(argv[4]);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      if (argv[1] === "network" && argv[2] === "ls") {
        return { ok: true, code: 0, stdout: `${NET_OURS}\n${NET_FOREIGN}\n`, stderr: "" };
      }
      if (argv[1] === "network" && argv[2] === "inspect") {
        const target = argv[argv.length - 1];
        const byNet: Record<string, object> = {
          [NET_OURS]: {
            Id: NET_OURS,
            Labels: {
              "bazarr-plus.managed": "true",
              "bazarr-plus.owner": OWNER_ID,
              "bazarr-plus.creator": SELF_ID,
            },
            // Self AND an unrelated endpoint listed: ONLY self may be disconnected!
            Containers: {
              [SELF_ID]: { Name: "bazarr" },
              [OTHER_ENDPOINT_ID]: { Name: "unrelated" },
            },
          },
          [NET_FOREIGN]: {
            Id: NET_FOREIGN,
            Labels: {
              "bazarr-plus.managed": "true",
              "bazarr-plus.owner": OWNER_ID,
              "bazarr-plus.creator": FOREIGN_CREATOR_ID,
            },
            Containers: {},
          },
        };
        return { ok: true, code: 0, stdout: JSON.stringify(byNet[target]), stderr: "" };
      }
      if (argv[1] === "network" && argv[2] === "disconnect") {
        disconnected.push([argv[4], argv[5]]);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      if (argv[1] === "network" && argv[2] === "rm") {
        removedNets.push(argv[3]);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      if (argv[1] === "volume" && argv[2] === "ls") {
        return {
          ok: true,
          code: 0,
          stdout: [VOL_OURS, VOL_FOREIGN, VOL_BAD_NAME, VOL_BAD_ROLE, VOL_BAD_PLUGIN, VOL_WS_PLUGIN, VOL_WS_ROLE].join("\n") + "\n",
          stderr: "",
        };
      }
      if (argv[1] === "volume" && argv[2] === "inspect") {
        const target = argv[argv.length - 1];
        const byVol: Record<string, object> = {
          [VOL_OURS]: {
            Name: VOL_OURS,
            Labels: {
              "bazarr-plus.managed": "true",
              "bazarr-plus.owner": OWNER_ID,
              "bazarr-plus.plugin": "whisper",
              "bazarr-plus.role": "cache",
              "bazarr-plus.creator": SELF_ID,
            },
          },
          [VOL_FOREIGN]: {
            Name: VOL_FOREIGN,
            Labels: {
              "bazarr-plus.managed": "true",
              "bazarr-plus.owner": OWNER_ID,
              "bazarr-plus.plugin": "other",
              "bazarr-plus.role": "cache",
              "bazarr-plus.creator": FOREIGN_CREATOR_ID,
            },
          },
          [VOL_BAD_NAME]: {
            Name: VOL_BAD_NAME,
            Labels: {
              "bazarr-plus.managed": "true",
              "bazarr-plus.owner": OWNER_ID,
              "bazarr-plus.plugin": "whisper",
              "bazarr-plus.role": "cache",
              "bazarr-plus.creator": SELF_ID,
            },
          },
          [VOL_BAD_ROLE]: {
            Name: VOL_BAD_ROLE,
            Labels: {
              "bazarr-plus.managed": "true",
              "bazarr-plus.owner": OWNER_ID,
              "bazarr-plus.plugin": "badrole",
              "bazarr-plus.role": "daemon",
              "bazarr-plus.creator": SELF_ID,
            },
          },
          [VOL_BAD_PLUGIN]: {
            Name: VOL_BAD_PLUGIN,
            Labels: {
              "bazarr-plus.managed": "true",
              "bazarr-plus.owner": OWNER_ID,
              "bazarr-plus.plugin": "INVALID-PLUGIN",
              "bazarr-plus.role": "cache",
              "bazarr-plus.creator": SELF_ID,
            },
          },
          [VOL_WS_PLUGIN]: {
            Name: VOL_WS_PLUGIN,
            Labels: {
              "bazarr-plus.managed": "true",
              "bazarr-plus.owner": OWNER_ID,
              "bazarr-plus.plugin": " wsplugin ",
              "bazarr-plus.role": "cache",
              "bazarr-plus.creator": SELF_ID,
            },
          },
          [VOL_WS_ROLE]: {
            Name: VOL_WS_ROLE,
            Labels: {
              "bazarr-plus.managed": "true",
              "bazarr-plus.owner": OWNER_ID,
              "bazarr-plus.plugin": "wsrole",
              "bazarr-plus.role": " cache ",
              "bazarr-plus.creator": SELF_ID,
            },
          },
        };
        return { ok: true, code: 0, stdout: JSON.stringify(byVol[target]), stderr: "" };
      }
      if (argv[1] === "volume" && argv[2] === "rm") {
        removedVols.push(argv[3]);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };

    const res = await cleanupBazarrManagedOci(dir, { execFn, removeVolumes: true });
    expect(res.ownerId).toBe(OWNER_ID);
    expect(res.removedContainers).toEqual([CTR_OURS, CTR_GONE_CREATOR]);
    expect(res.skippedForeignContainers).toEqual([CTR_FOREIGN]);
    expect(disconnected).toEqual([[NET_OURS, SELF_ID]]);
    expect(res.removedNetworks).toEqual([NET_OURS]);
    expect(res.skippedForeignNetworks).toEqual([NET_FOREIGN]);
    expect(res.removedVolumes).toEqual([VOL_OURS]);
    expect(res.skippedForeignVolumes).toEqual([VOL_FOREIGN]);
    // Daemon error inspecting ERR_CREATOR_ID failed closed (preserved container and flagged incomplete).
    expect(res.incomplete).toBe(true);
    expect(res.errors.some((e) => e.includes(ERR_CREATOR_ID))).toBe(true);
    expect(removedCtrs).toEqual([CTR_OURS, CTR_GONE_CREATOR]);
    expect(removedNets).toEqual([NET_OURS]);
    expect(removedVols).toEqual([VOL_OURS]);
  });

  test("fails closed on Compose discovery failure and failed short-ID expansion, protects short self-ID prefixes, rejects truncated inspected IDs, and treats missing bazarr service or disappeared network cleanly", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-oci-"));
    const hubDir = join(dir, "config", "bazarr", "provider_hub");
    mkdirSync(hubDir, { recursive: true });
    writeFileSync(join(hubDir, "oci_owner_id"), `${OWNER_ID}\n`);
    writeFileSync(join(dir, "docker-compose.yml"), "services:\n  sonarr:\n    image: x\n");

    // 1. Failed docker compose ps -> fails closed with ZERO destructive Docker calls!
    const composeFailCalls: string[][] = [];
    const composeFail = await cleanupBazarrManagedOci(dir, {
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        composeFailCalls.push(argv);
        if (argv[1] === "compose") return { ok: false, code: 1, stdout: "", stderr: "daemon unreachable" };
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    expect(composeFail.incomplete).toBe(true);
    expect(composeFailCalls).toHaveLength(1);

    // 2. Short self ID where expansion fails -> fails closed with ZERO rm calls!
    const shortExpandFailCalls: string[][] = [];
    const shortExpandFail = await cleanupBazarrManagedOci(dir, {
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        shortExpandFailCalls.push(argv);
        if (argv[1] === "compose") return { ok: true, code: 0, stdout: `${SELF_ID.slice(0, 12)}\n`, stderr: "" };
        if (argv[1] === "inspect") return { ok: false, code: 1, stdout: "", stderr: "daemon busy" };
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    expect(shortExpandFail.incomplete).toBe(true);
    expect(shortExpandFailCalls.some((c) => c[1] === "rm")).toBe(false);

    // 3. Explicit short selfContainerId still protects matching full ID via prefix match,
    //    AND truncated inspected container/network IDs are rejected before rm!
    const rmCalls: string[][] = [];
    const shortSelfAndTruncated = await cleanupBazarrManagedOci(dir, {
      selfContainerId: SELF_ID.slice(0, 12),
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv[1] === "ps") return { ok: true, code: 0, stdout: `${SELF_ID}\n1234567890ab\n`, stderr: "" };
        if (argv[1] === "inspect" && argv.includes("{{json .}}")) {
          const target = argv[argv.length - 1];
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              Id: target,
              Config: { Labels: { "bazarr-plus.managed": "true", "bazarr-plus.owner": OWNER_ID } },
            }),
            stderr: "",
          };
        }
        if (argv[1] === "network" && argv[2] === "ls") return { ok: true, code: 0, stdout: "abcdef012345\n", stderr: "" };
        if (argv[1] === "network" && argv[2] === "inspect") {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              Id: "abcdef012345",
              Labels: { "bazarr-plus.managed": "true", "bazarr-plus.owner": OWNER_ID },
            }),
            stderr: "",
          };
        }
        if (argv[1] === "rm" || (argv[1] === "network" && argv[2] === "rm")) {
          rmCalls.push(argv);
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    expect(rmCalls).toHaveLength(0);
    expect(shortSelfAndTruncated.removedContainers).toEqual([]);
    expect(shortSelfAndTruncated.removedNetworks).toEqual([]);
    expect(shortSelfAndTruncated.incomplete).toBe(true);
    expect(shortSelfAndTruncated.errors.some((e) => e.includes("full 64-char container ID"))).toBe(true);
    expect(shortSelfAndTruncated.errors.some((e) => e.includes("full 64-char network ID"))).toBe(true);

    // 4. Removed bazarr service ("no such service: bazarr") and disappeared network ("network <id> not found")
    //    must BOTH complete cleanly with incomplete: false!
    const cleanMissing = await cleanupBazarrManagedOci(dir, {
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv[1] === "compose") return { ok: false, code: 1, stdout: "", stderr: "no such service: bazarr" };
        if (argv[1] === "ps") return { ok: true, code: 0, stdout: "", stderr: "" };
        if (argv[1] === "network" && argv[2] === "ls") return { ok: true, code: 0, stdout: `${NET_OURS}\n`, stderr: "" };
        if (argv[1] === "network" && argv[2] === "inspect") {
          return {
            ok: false,
            code: 1,
            stdout: "",
            stderr: `Error response from daemon: network ${NET_OURS} not found`,
          };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    expect(cleanMissing.incomplete).toBe(false);
    expect(cleanMissing.errors).toEqual([]);
  });

  test("surfaces discovery failures and partial network removals accurately", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-oci-"));
    const hubDir = join(dir, "config", "bazarr", "provider_hub");
    mkdirSync(hubDir, { recursive: true });
    writeFileSync(join(hubDir, "oci_owner_id"), `${OWNER_ID}\n`);

    const execFn: ExecFn = async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv[1] === "ps") {
        return { ok: false, code: 1, stdout: "", stderr: "daemon unreachable" };
      }
      if (argv[1] === "network" && argv[2] === "ls") {
        return { ok: true, code: 0, stdout: `${NET_OURS}\n${NET_FOREIGN}\n`, stderr: "" };
      }
      if (argv[1] === "network" && argv[2] === "inspect") {
        const target = argv[argv.length - 1];
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            Id: target,
            Labels: { "bazarr-plus.managed": "true", "bazarr-plus.owner": OWNER_ID },
          }),
          stderr: "",
        };
      }
      if (argv[1] === "network" && argv[2] === "rm" && argv[3] === NET_FOREIGN) {
        return { ok: false, code: 1, stdout: "", stderr: "network in use" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };

    const res = await cleanupBazarrManagedOci(dir, { execFn });
    expect(res.incomplete).toBe(true);
    expect(res.removedNetworks).toEqual([NET_OURS]);
    expect(res.errors.some((e) => e.includes("daemon unreachable"))).toBe(true);
    expect(res.errors.some((e) => e.includes(NET_FOREIGN) && e.includes("network in use"))).toBe(true);
  });

  test("inspectBazarrOciOwnerId reports malformed without blocking when oci_owner_id is a FIFO", () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-oci-fifo-"));
    const hubDir = join(dir, "config", "bazarr", "provider_hub");
    mkdirSync(hubDir, { recursive: true });
    const fifoPath = join(hubDir, "oci_owner_id");
    const mk = childSpawnSync("mkfifo", [fifoPath], { encoding: "utf-8" });
    expect(mk.status).toBe(0);

    const ociModPath = resolve(import.meta.dir, "../../src/wiring/bazarr-oci.ts");
    const script = `
      const { inspectBazarrOciOwnerId } = await import(${JSON.stringify(ociModPath)});
      const res = inspectBazarrOciOwnerId(${JSON.stringify(dir)});
      console.log(JSON.stringify(res));
      process.exit(res.status === "malformed" ? 0 : 1);
    `;
    const child = childSpawnSync(process.execPath, ["-e", script], {
      timeout: 2000,
      encoding: "utf-8",
    });
    expect(child.error).toBeUndefined();
    expect(child.signal).toBeNull();
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout.trim()).status).toBe("malformed");
  });
});
