import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  cleanupBazarrManagedOci,
  readBazarrOciOwnerId,
  type ExecFn,
} from "../../src/wiring/bazarr-oci.js";

describe("cleanupBazarrManagedOci", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  test("returns no-op when oci_owner_id does not exist", async () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-oci-"));
    const calls: Array<string | string[]> = [];
    const execFn: ExecFn = async (cmd) => {
      calls.push(cmd);
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };
    const res = await cleanupBazarrManagedOci(dir, { execFn });
    expect(res).toEqual({ ownerId: null, removedContainers: [], removedNetworks: [] });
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
        return { ok: true, code: 0, stdout: "net1\n", stderr: "" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };

    const res = await cleanupBazarrManagedOci(dir, { execFn });
    expect(res).toEqual({
      ownerId: "deadbeef1234",
      removedContainers: ["ctr1", "ctr2"],
      removedNetworks: ["net1"],
    });
    expect(calls[0]).toContain("label=bazarr-plus.managed=true");
    expect(calls[0]).toContain("label=bazarr-plus.owner=deadbeef1234");
    expect(calls[1]).toEqual(["docker", "rm", "-f", "ctr1", "ctr2"]);
    expect(calls[2]).toContain("label=bazarr-plus.managed=true");
    expect(calls[2]).toContain("label=bazarr-plus.owner=deadbeef1234");
    expect(calls[3]).toEqual(["docker", "network", "rm", "net1"]);
  });
});
