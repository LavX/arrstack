import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  cleanupBazarrManagedOci,
  inspectBazarrOciOwnerId,
  readBazarrOciOwnerId,
  type ExecFn,
} from "../../src/wiring/bazarr-oci.js";

describe("cleanupBazarrManagedOci", () => {
  let dir = "";
  afterEach(() => {
    if (dir) {
      try { chmodSync(join(dir, "config", "bazarr", "provider_hub", "oci_owner_id"), 0o600); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
    dir = "";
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
      incomplete: false,
      errors: [],
    });
    expect(calls).toHaveLength(0);
  });

  test("flags malformed oci_owner_id as incomplete with explicit warning and makes zero Docker calls", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-oci-"));
    const hubDir = join(dir, "config", "bazarr", "provider_hub");
    mkdirSync(hubDir, { recursive: true });
    writeFileSync(join(hubDir, "oci_owner_id"), "bad owner; id!\n");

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
    expect(logs.some((l) => l.includes("OCI cleanup skipped"))).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("scopes container and network cleanup to bazarr-plus.managed=true and bazarr-plus.owner=<ownerId>", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-oci-"));
    const hubDir = join(dir, "config", "bazarr", "provider_hub");
    mkdirSync(hubDir, { recursive: true });
    writeFileSync(join(hubDir, "oci_owner_id"), "deadbeef1234\n");

    expect(readBazarrOciOwnerId(dir)).toBe("deadbeef1234");

    const calls: string[][] = [];
    const execFn: ExecFn = async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      calls.push(argv);
      if (argv[1] === "ps") {
        return { ok: true, code: 0, stdout: "ctr1\nctr2\n", stderr: "" };
      }
      if (argv[1] === "network" && argv[2] === "ls") {
        return { ok: true, code: 0, stdout: "net1\nnet2\n", stderr: "" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };

    const res = await cleanupBazarrManagedOci(dir, { execFn });
    expect(res).toEqual({
      ownerId: "deadbeef1234",
      removedContainers: ["ctr1", "ctr2"],
      removedNetworks: ["net1", "net2"],
      incomplete: false,
      errors: [],
    });
    expect(calls[0]).toContain("label=bazarr-plus.managed=true");
    expect(calls[0]).toContain("label=bazarr-plus.owner=deadbeef1234");
    expect(calls[1]).toEqual(["docker", "rm", "-f", "ctr1"]);
    expect(calls[2]).toEqual(["docker", "rm", "-f", "ctr2"]);
    expect(calls[3]).toContain("label=bazarr-plus.managed=true");
    expect(calls[3]).toContain("label=bazarr-plus.owner=deadbeef1234");
    expect(calls[4]).toEqual(["docker", "network", "rm", "net1"]);
    expect(calls[5]).toEqual(["docker", "network", "rm", "net2"]);
  });

  test("surfaces discovery failures and partial network removals accurately", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-oci-"));
    const hubDir = join(dir, "config", "bazarr", "provider_hub");
    mkdirSync(hubDir, { recursive: true });
    writeFileSync(join(hubDir, "oci_owner_id"), "owner99\n");

    const logs: string[] = [];
    const execFn: ExecFn = async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv[1] === "ps") {
        return { ok: false, code: 1, stdout: "", stderr: "daemon unreachable" };
      }
      if (argv[1] === "network" && argv[2] === "ls") {
        return { ok: true, code: 0, stdout: "net1\nnet2\n", stderr: "" };
      }
      if (argv[1] === "network" && argv[2] === "rm" && argv[3] === "net2") {
        return { ok: false, code: 1, stdout: "", stderr: "network in use" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };

    const res = await cleanupBazarrManagedOci(dir, { execFn, log: (m) => logs.push(m) });
    expect(res.incomplete).toBe(true);
    expect(res.removedNetworks).toEqual(["net1"]);
    expect(res.errors.some((e) => e.includes("daemon unreachable"))).toBe(true);
    expect(res.errors.some((e) => e.includes("net2") && e.includes("network in use"))).toBe(true);
    expect(logs.some((l) => l.includes("daemon unreachable"))).toBe(true);
  });
});
