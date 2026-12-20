import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { join } from "node:path";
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
const CTR_OURS = "1111111111111111111111111111111111111111111111111111111111111111";
const CTR_GONE_CREATOR = "2222222222222222222222222222222222222222222222222222222222222222";
const CTR_FOREIGN = "3333333333333333333333333333333333333333333333333333333333333333";
const CTR_ERR_CREATOR = "4444444444444444444444444444444444444444444444444444444444444444";
const NET_OURS = "5555555555555555555555555555555555555555555555555555555555555555";
const NET_FOREIGN = "6666666666666666666666666666666666666666666666666666666666666666";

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
      skippedForeignContainers: [],
      skippedForeignNetworks: [],
      incomplete: false,
      errors: [],
    });
    expect(calls).toHaveLength(0);
  });

  test("enforces exact 16 lowercase hex oci_owner_id contract and makes zero Docker calls on malformed files", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-oci-"));
    const hubDir = join(dir, "config", "bazarr", "provider_hub");
    mkdirSync(hubDir, { recursive: true });

    for (const invalid of ["bad owner; id!", "deadbeef1234", "DEADBEEF01234567", "owner-abc1234567"]) {
      writeFileSync(join(hubDir, "oci_owner_id"), `${invalid}\n`);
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
  });

  test("re-inspects ownership, enforces bazarr-plus.creator protection, skips self & foreign creators, and acts on full IDs", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-oci-"));
    const hubDir = join(dir, "config", "bazarr", "provider_hub");
    mkdirSync(hubDir, { recursive: true });
    writeFileSync(join(hubDir, "oci_owner_id"), `${OWNER_ID}\n`);
    writeFileSync(join(dir, "docker-compose.yml"), "services:\n  bazarr:\n    image: x\n");

    expect(readBazarrOciOwnerId(dir)).toBe(OWNER_ID);

    const removedCtrs: string[] = [];
    const removedNets: string[] = [];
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
        removedCtrs.push(argv[3]);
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
          },
          [NET_FOREIGN]: {
            Id: NET_FOREIGN,
            Labels: {
              "bazarr-plus.managed": "true",
              "bazarr-plus.owner": OWNER_ID,
              "bazarr-plus.creator": FOREIGN_CREATOR_ID,
            },
          },
        };
        return { ok: true, code: 0, stdout: JSON.stringify(byNet[target]), stderr: "" };
      }
      if (argv[1] === "network" && argv[2] === "rm") {
        removedNets.push(argv[3]);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };

    const res = await cleanupBazarrManagedOci(dir, { execFn });
    expect(res.ownerId).toBe(OWNER_ID);
    expect(res.removedContainers).toEqual([CTR_OURS, CTR_GONE_CREATOR]);
    expect(res.skippedForeignContainers).toEqual([CTR_FOREIGN]);
    expect(res.removedNetworks).toEqual([NET_OURS]);
    expect(res.skippedForeignNetworks).toEqual([NET_FOREIGN]);
    // Daemon error inspecting ERR_CREATOR_ID failed closed (preserved container and flagged incomplete).
    expect(res.incomplete).toBe(true);
    expect(res.errors.some((e) => e.includes(ERR_CREATOR_ID))).toBe(true);
    expect(removedCtrs).toEqual([CTR_OURS, CTR_GONE_CREATOR]);
    expect(removedNets).toEqual([NET_OURS]);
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
});
