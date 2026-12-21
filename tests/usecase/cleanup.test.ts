import { test, expect, afterEach } from "bun:test";
import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  chmodSync,
  renameSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import {
  assertNoForeignProjectContainers,
  classifyFreshPartialPurge,
  ensureStackStopped,
  findMediaPurgeConflict,
  findMountedPurgeConflict,
  purgeInstallDir,
  purgeInstallDirDetailed,
  resetInstallDirForFresh,
  validateAbsoluteMediaPaths,
  validateInstallDirPath,
} from "../../src/usecase/cleanup.js";
import { runUninstall } from "../../src/usecase/uninstall.js";
import { prepareCaddyAutosaveDir } from "../../src/usecase/install.js";
import { UnsafePathError, chownDirNoFollow } from "../../src/lib/fs.js";
import { shellQuote } from "../../src/lib/shell.js";
import { writeState } from "../../src/state/store.js";

const tempDirs: string[] = [];
const restoreModes: Array<{ path: string; mode: number }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const item of restoreModes.splice(0).reverse()) {
    try { chmodSync(item.path, item.mode); } catch { /* ignore */ }
  }
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test("purgeInstallDir removes installer-generated files (including stale state.json.tmp) and preserves sibling storage", async () => {
  const root = makeTempDir("arrstack-purge-");
  const installDir = join(root, "arrstack");
  const storageRoot = join(root, "data");
  mkdirSync(installDir, { recursive: true });
  mkdirSync(storageRoot, { recursive: true });

  writeFileSync(join(installDir, "state.json"), "{}");
  writeFileSync(join(installDir, "state.json.tmp"), "{}");
  writeFileSync(join(installDir, ".state.json.99999.0123456789abcdef.tmp"), "{}");
  writeFileSync(join(installDir, "admin.txt"), "user\npass\n");
  writeFileSync(join(installDir, "docker-compose.yml"), "version: '3'\n");
  writeFileSync(join(installDir, ".env"), "FOO=bar\n");
  writeFileSync(join(installDir, "Caddyfile"), "localhost {}\n");
  writeFileSync(join(installDir, "FIRST-RUN.md"), "# first run\n");
  writeFileSync(join(installDir, "install.log"), "log\n");
  mkdirSync(join(installDir, "config", "sonarr"), { recursive: true });
  writeFileSync(join(installDir, "config", "sonarr", "config.xml"), "<Config/>");
  mkdirSync(join(installDir, "caddy"), { recursive: true });
  writeFileSync(join(installDir, "caddy", "Dockerfile"), "FROM caddy\n");

  writeFileSync(join(storageRoot, "movie.mkv"), "binary-ish");
  mkdirSync(join(storageRoot, "media", "tv"), { recursive: true });
  writeFileSync(join(storageRoot, "media", "tv", "episode.mkv"), "binary-ish");

  await purgeInstallDir(installDir);

  for (const entry of [
    "state.json",
    "state.json.tmp",
    ".state.json.99999.0123456789abcdef.tmp",
    "admin.txt",
    "docker-compose.yml",
    ".env",
    "Caddyfile",
    "FIRST-RUN.md",
    "install.log",
    "config",
    "caddy",
  ]) {
    expect(existsSync(join(installDir, entry))).toBe(false);
  }

  expect(existsSync(storageRoot)).toBe(true);
  expect(existsSync(join(storageRoot, "movie.mkv"))).toBe(true);
  expect(existsSync(join(storageRoot, "media", "tv", "episode.mkv"))).toBe(true);
});

test("purgeInstallDir is idempotent when files are already absent and does not claim nonexistent files were removed", async () => {
  const installDir = makeTempDir("arrstack-purge-empty-");
  expect(await purgeInstallDir(installDir)).toEqual([]);
  expect(await purgeInstallDir(installDir)).toEqual([]);
  expect(existsSync(installDir)).toBe(true);
});

test("runUninstall cleans Bazarr+ managed OCI resources before purging config/ and preserves oci_owner_id if cleanup fails", async () => {
  const ownerId = "aabbccdd11223344";
  const ctrId = "1111111111111111111111111111111111111111111111111111111111111111";

  // Case 1: OCI cleanup succeeds -> managed container removed BEFORE config/ (and oci_owner_id) is deleted.
  const okDir = makeTempDir("arrstack-uninst-ok-");
  const hubDir = join(okDir, "config", "bazarr", "provider_hub");
  mkdirSync(hubDir, { recursive: true });
  writeFileSync(join(hubDir, "oci_owner_id"), `${ownerId}\n`);
  writeFileSync(join(okDir, "docker-compose.yml"), "services:\n  bazarr:\n    image: x\n");
  writeState(okDir, {
    schema_version: 1,
    installer_version: "1.2.3",
    install_dir: okDir,
    storage_root: "/data",
    extra_paths: [],
    admin: { username: "admin" },
    services_enabled: ["bazarr"],
    gpu: { vendor: "none" },
    remote_access: { mode: "none" },
    local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
    vpn: { enabled: false },
    timezone: "UTC",
    puid: 1000,
    pgid: 1000,
    subtitle_languages: ["en"],
    api_keys: {},
    secrets: {},
  });

  const removed: string[] = [];
  await runUninstall(okDir, true, {
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv[1] === "ps" && argv.includes("label=bazarr-plus.managed=true")) {
        return { ok: true, code: 0, stdout: `${ctrId}\n`, stderr: "" };
      }
      if (argv[1] === "inspect" && argv.includes("{{json .}}")) {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            Id: ctrId,
            Config: { Labels: { "bazarr-plus.managed": "true", "bazarr-plus.owner": ownerId } },
          }),
          stderr: "",
        };
      }
      if (argv[1] === "rm") {
        removed.push(argv[argv.length - 1]);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  expect(removed).toEqual([ctrId]);
  expect(existsSync(join(okDir, "config"))).toBe(false);

  // Case 2: OCI cleanup fails (daemon error) -> other files purged, oci_owner_id preserved,
  // and runUninstall --purge throws (nonzero exit) so full-wipe scripts abort before media deletion.
  const failDir = makeTempDir("arrstack-uninst-fail-");
  const failHub = join(failDir, "config", "bazarr", "provider_hub");
  mkdirSync(failHub, { recursive: true });
  writeFileSync(join(failHub, "oci_owner_id"), `${ownerId}\n`);
  writeFileSync(join(failDir, "config", "bazarr", "other.txt"), "delete me");
  writeFileSync(join(failDir, "docker-compose.yml"), "services:\n  bazarr:\n    image: x\n");
  writeState(failDir, {
    schema_version: 1,
    installer_version: "1.2.3",
    install_dir: failDir,
    storage_root: "/data",
    extra_paths: [],
    admin: { username: "admin" },
    services_enabled: ["bazarr"],
    gpu: { vendor: "none" },
    remote_access: { mode: "none" },
    local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
    vpn: { enabled: false },
    timezone: "UTC",
    puid: 1000,
    pgid: 1000,
    subtitle_languages: ["en"],
    api_keys: {},
    secrets: {},
  });

  // Case 2a: Ordinary (non-purge) uninstall ALSO throws on incomplete OCI cleanup so recovery
  // scripts using `set -e` abort before moving config/ or restoring backups.
  await expect(
    runUninstall(failDir, false, {
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv[1] === "ps" && argv.includes("label=bazarr-plus.managed=true")) {
          return { ok: false, code: 1, stdout: "", stderr: "daemon offline" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    }),
  ).rejects.toThrow(/OCI cleanup was incomplete/i);
  expect(existsSync(join(failDir, "config", "bazarr", "other.txt"))).toBe(true);

  // Case 2b: Purge uninstall purges other files, preserves oci_owner_id, and throws nonzero.
  await expect(
    runUninstall(failDir, true, {
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv[1] === "ps" && argv.includes("label=bazarr-plus.managed=true")) {
          return { ok: false, code: 1, stdout: "", stderr: "daemon offline" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    }),
  ).rejects.toThrow(/OCI cleanup was incomplete/i);
  expect(existsSync(join(failDir, "config", "bazarr", "other.txt"))).toBe(false);
  expect(readFileSync(join(failHub, "oci_owner_id"), "utf-8").trim()).toBe(ownerId);
});

test("resetInstallDirForFresh (--fresh) removes managed OCI resources, preserves unreadable oci_owner_id IN PLACE, and warns-and-continues on non-owner EACCES dirs like Caddy", async () => {
  const ownerId = "aabbccdd11223344";
  const ctrId = "1111111111111111111111111111111111111111111111111111111111111111";
  const volName = "bazarr-plus-aabbccdd-whisper-cache";

  // Case 1: Clean --fresh removes managed container & cache volume, then purges config/.
  const freshDir = makeTempDir("arrstack-fresh-ok-");
  const freshHub = join(freshDir, "config", "bazarr", "provider_hub");
  mkdirSync(freshHub, { recursive: true });
  writeFileSync(join(freshHub, "oci_owner_id"), `${ownerId}\n`);
  writeFileSync(join(freshDir, "docker-compose.yml"), "services:\n  bazarr:\n    image: x\n");
  writeFileSync(join(freshDir, "state.json"), '{"storage_root":"/data"}');

  const removedVols: string[] = [];
  const okRes = await resetInstallDirForFresh(freshDir, {
    log: () => {},
    warn: () => {},
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv[1] === "ps" && argv.includes("label=bazarr-plus.managed=true")) {
        return { ok: true, code: 0, stdout: `${ctrId}\n`, stderr: "" };
      }
      if (argv[1] === "inspect" && argv.includes("{{json .}}")) {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            Id: ctrId,
            Config: { Labels: { "bazarr-plus.managed": "true", "bazarr-plus.owner": ownerId } },
          }),
          stderr: "",
        };
      }
      if (argv[1] === "volume" && argv[2] === "ls") return { ok: true, code: 0, stdout: `${volName}\n`, stderr: "" };
      if (argv[1] === "volume" && argv[2] === "inspect") {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            Name: volName,
            Labels: {
              "bazarr-plus.managed": "true",
              "bazarr-plus.owner": ownerId,
              "bazarr-plus.plugin": "whisper",
              "bazarr-plus.role": "cache",
            },
          }),
          stderr: "",
        };
      }
      if (argv[1] === "volume" && argv[2] === "rm") {
        removedVols.push(argv[3]);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  expect(okRes.ociCleanup.removedContainers).toEqual([ctrId]);
  expect(removedVols).toEqual([volName]);
  expect(okRes.ownerIdPreserved).toBe(false);
  expect(existsSync(join(freshDir, "config"))).toBe(false);

  if (typeof process.getuid === "function" && process.getuid() === 0) return;

  // Case 2: Unreadable (mode 000) oci_owner_id inside a writable directory survives purge IN PLACE.
  const unreadableDir = makeTempDir("arrstack-fresh-unreadable-");
  const unreadableHub = join(unreadableDir, "config", "bazarr", "provider_hub");
  mkdirSync(unreadableHub, { recursive: true });
  const ownerPath = join(unreadableHub, "oci_owner_id");
  writeFileSync(ownerPath, `${ownerId}\n`);
  writeFileSync(join(unreadableDir, "config", "bazarr", "sibling.txt"), "delete me");
  chmodSync(ownerPath, 0o000);
  restoreModes.push({ path: ownerPath, mode: 0o600 });

  const warns: string[] = [];
  const res = await resetInstallDirForFresh(unreadableDir, {
    log: () => {},
    warn: (m) => warns.push(m),
    execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
  });
  expect(res.ociCleanup.incomplete).toBe(true);
  expect(res.ownerIdPreserved).toBe(true);
  expect(res.partial).toBe(true);
  expect(res.removed).not.toContain(join(unreadableDir, "config"));
  expect(existsSync(ownerPath)).toBe(true);
  expect(existsSync(join(unreadableDir, "config", "bazarr", "sibling.txt"))).toBe(false);
  expect(warns.some((w) => w.includes("Preserved") && w.includes(ownerPath))).toBe(true);

  // Case 3: Non-owner EACCES directory (e.g. Caddy's root-owned config/caddy/caddy) MUST warn and continue!
  const caddyEaccesDir = makeTempDir("arrstack-fresh-caddy-");
  const lockedCaddy = join(caddyEaccesDir, "config", "caddy", "caddy");
  mkdirSync(lockedCaddy, { recursive: true });
  writeFileSync(join(lockedCaddy, "autosave.json"), "{}");
  writeFileSync(join(caddyEaccesDir, "state.json"), '{"storage_root":"/data"}');
  chmodSync(lockedCaddy, 0o500);
  restoreModes.push({ path: lockedCaddy, mode: 0o700 });

  const caddyRes = await resetInstallDirForFresh(caddyEaccesDir, {
    log: () => {},
    warn: () => {},
    execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
  });
  expect(caddyRes.partial).toBe(true);
  expect(existsSync(join(caddyEaccesDir, "state.json"))).toBe(false);

  // Case 4: oci_owner_id was absent during preflight, created right before shutdown completed,
  // and OCI cleanup failed -> post-shutdown preservation MUST keep the newly created oci_owner_id!
  const lateOwnerDir = makeTempDir("arrstack-fresh-late-owner-");
  writeFileSync(join(lateOwnerDir, "docker-compose.yml"), "services:\n  bazarr:\n    image: x\n");
  writeFileSync(join(lateOwnerDir, "state.json"), '{"storage_root":"/data"}');
  const lateRes = await resetInstallDirForFresh(lateOwnerDir, {
    log: () => {},
    warn: () => {},
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv.includes("down")) {
        // Bazarr+ writes oci_owner_id before shutdown finishes!
        const lateHub = join(lateOwnerDir, "config", "bazarr", "provider_hub");
        mkdirSync(lateHub, { recursive: true });
        writeFileSync(join(lateHub, "oci_owner_id"), `${ownerId}\n`);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      if (argv[1] === "ps" && argv.includes("label=bazarr-plus.managed=true")) {
        return { ok: false, code: 1, stdout: "", stderr: "daemon offline" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  expect(lateRes.ociCleanup.incomplete).toBe(true);
  expect(lateRes.ownerIdPreserved).toBe(true);
  expect(readFileSync(join(lateOwnerDir, "config", "bazarr", "provider_hub", "oci_owner_id"), "utf-8").trim()).toBe(ownerId);
});

test("in-place purge never traverses a symlinked config/bazarr, and resetInstallDirForFresh aborts BEFORE deleting state or running Docker cleanup on symlinked config/bazarr or oci_owner_id", async () => {
  const root = makeTempDir("arrstack-symlink-");
  const installDir = join(root, "stack");
  const externalDir = join(root, "external-bazarr");
  mkdirSync(join(installDir, "config", "sonarr"), { recursive: true });
  mkdirSync(join(externalDir, "provider_hub"), { recursive: true });
  writeFileSync(join(installDir, "state.json"), '{"keep":true,"storage_root":"/data"}');
  writeFileSync(join(installDir, "config", "sonarr", "config.xml"), "<Config/>");
  writeFileSync(join(externalDir, "user-data.txt"), "precious host data");
  writeFileSync(join(externalDir, "provider_hub", "oci_owner_id"), "aabbccdd11223344\n");
  symlinkSync(externalDir, join(installDir, "config", "bazarr"));

  // Preflight in resetInstallDirForFresh aborts BEFORE stopping containers, running Docker cleanup, or deleting state.json!
  const dockerCalls: string[][] = [];
  await expect(
    resetInstallDirForFresh(installDir, {
      log: () => {},
      warn: () => {},
      execFn: async (cmd) => {
        dockerCalls.push(Array.isArray(cmd) ? cmd : [cmd]);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    }),
  ).rejects.toThrow(/symlink or non-directory/);
  expect(dockerCalls).toHaveLength(0);
  expect(existsSync(join(installDir, "state.json"))).toBe(true);
  expect(readFileSync(join(externalDir, "user-data.txt"), "utf-8")).toBe("precious host data");

  // Also reject a symlinked oci_owner_id regular-file check before deleting state.json!
  const symOwnerStack = join(root, "stack-sym-owner");
  mkdirSync(join(symOwnerStack, "config", "bazarr", "provider_hub"), { recursive: true });
  writeFileSync(join(symOwnerStack, "state.json"), '{"keep":true,"storage_root":"/data"}');
  symlinkSync(
    join(externalDir, "provider_hub", "oci_owner_id"),
    join(symOwnerStack, "config", "bazarr", "provider_hub", "oci_owner_id"),
  );
  await expect(
    resetInstallDirForFresh(symOwnerStack, {
      log: () => {},
      warn: () => {},
      execFn: async (cmd) => {
        dockerCalls.push(Array.isArray(cmd) ? cmd : [cmd]);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    }),
  ).rejects.toThrow(/not a regular file/);
  expect(dockerCalls).toHaveLength(0);
  expect(existsSync(join(symOwnerStack, "state.json"))).toBe(true);

  // Direct purgeInstallDirDetailed also refuses to traverse symlinked config/bazarr.
  const res = await purgeInstallDirDetailed(installDir, { preserveOciOwnerId: true });
  expect(res.partial).toBe(true);
  expect(res.removed).not.toContain(join(installDir, "config"));
  expect(res.preserved).toContain(join(installDir, "config", "bazarr"));
  expect(existsSync(join(installDir, "config", "sonarr"))).toBe(false);
  expect(readFileSync(join(externalDir, "user-data.txt"), "utf-8")).toBe("precious host data");
  expect(existsSync(join(externalDir, "provider_hub", "oci_owner_id"))).toBe(true);
});

test("teardown guards handle failed down (running vs ps-fail vs empty), successful down with surviving orphan, and missing docker-compose.yml", async () => {
  const makeStack = (withCompose: boolean) => {
    const dir = makeTempDir("arrstack-guard-");
    mkdirSync(join(dir, "config", "bazarr", "provider_hub"), { recursive: true });
    writeFileSync(join(dir, "config", "bazarr", "provider_hub", "oci_owner_id"), "aabbccdd11223344\n");
    writeFileSync(join(dir, "config", "bazarr", "keep.txt"), "running");
    if (withCompose) {
      writeFileSync(join(dir, "docker-compose.yml"), "services:\n  bazarr:\n    image: x\n");
    }
    writeState(dir, {
      schema_version: 1,
      installer_version: "1.2.3",
      install_dir: dir,
      storage_root: "/data",
      extra_paths: [],
      admin: { username: "admin" },
      services_enabled: ["bazarr"],
      gpu: { vendor: "none" },
      remote_access: { mode: "none" },
      local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
      vpn: { enabled: false },
      timezone: "UTC",
      puid: 1000,
      pgid: 1000,
      subtitle_languages: ["en"],
      api_keys: {},
      secrets: {},
    });
    return dir;
  };

  // 1. down fails + containers remain -> abort for --fresh, uninstall --purge, AND ordinary uninstall!
  const runningDir = makeStack(true);
  const ociCalls: string[][] = [];
  const runningExec = async (cmd: string | string[]) => {
    const argv = Array.isArray(cmd) ? cmd : [cmd];
    if (argv.includes("config") && argv.includes("--format")) {
      return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
    }
    if (argv[1] === "ps" && argv.includes("label=com.docker.compose.project=arrstack")) {
      return { ok: true, code: 0, stdout: "", stderr: "" };
    }
    if (argv.includes("down")) return { ok: false, code: 1, stdout: "", stderr: "cannot stop bazarr" };
    if (argv.includes("ps") && argv.includes("-q")) {
      return { ok: true, code: 0, stdout: "still-running-ctr\n", stderr: "" };
    }
    ociCalls.push(argv);
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  await expect(
    resetInstallDirForFresh(runningDir, { execFn: runningExec, log: () => {}, warn: () => {} }),
  ).rejects.toThrow(/Cannot proceed with destructive teardown/);
  await expect(runUninstall(runningDir, true, { execFn: runningExec })).rejects.toThrow(
    /Cannot proceed with destructive teardown/,
  );
  await expect(runUninstall(runningDir, false, { execFn: runningExec })).rejects.toThrow(
    /Cannot proceed with destructive teardown/,
  );
  expect(ociCalls).toHaveLength(0);
  expect(existsSync(join(runningDir, "state.json"))).toBe(true);
  expect(existsSync(join(runningDir, "config", "bazarr", "keep.txt"))).toBe(true);

  // 2. down SUCCEEDS (exit 0), yet working-dir label check finds a surviving orphan -> MUST abort!
  const orphanAfterDownExec = async (cmd: string | string[]) => {
    const argv = Array.isArray(cmd) ? cmd : [cmd];
    if (argv.includes("config") && argv.includes("--format")) {
      return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
    }
    if (argv[1] === "ps" && argv.includes("label=com.docker.compose.project=arrstack")) {
      return { ok: true, code: 0, stdout: "", stderr: "" };
    }
    if (argv.includes("down")) return { ok: true, code: 0, stdout: "", stderr: "" };
    if (argv[1] === "ps" && argv.includes("label=com.docker.compose.project.working_dir")) {
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify({ id: "surviving-orphan-ctr", dir: runningDir }) + "\n",
        stderr: "",
      };
    }
    ociCalls.push(argv);
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  await expect(
    resetInstallDirForFresh(runningDir, { execFn: orphanAfterDownExec, log: () => {}, warn: () => {} }),
  ).rejects.toThrow(/orphan containers remain/);
  await expect(runUninstall(runningDir, true, { execFn: orphanAfterDownExec })).rejects.toThrow(
    /orphan containers remain/,
  );
  expect(ociCalls).toHaveLength(0);

  // 3. down fails + ps itself fails -> abort fail-closed!
  const psFailExec = async (cmd: string | string[]) => {
    const argv = Array.isArray(cmd) ? cmd : [cmd];
    if (argv.includes("config") && argv.includes("--format")) {
      return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
    }
    if (argv[1] === "ps" && argv.includes("label=com.docker.compose.project=arrstack")) {
      return { ok: true, code: 0, stdout: "", stderr: "" };
    }
    if (argv.includes("down")) return { ok: false, code: 1, stdout: "", stderr: "daemon error" };
    if (argv.includes("ps")) return { ok: false, code: 1, stdout: "", stderr: "daemon unreachable" };
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  await expect(
    resetInstallDirForFresh(runningDir, { execFn: psFailExec, log: () => {}, warn: () => {} }),
  ).rejects.toThrow(/could not verify containers stopped/);
  await expect(runUninstall(runningDir, true, { execFn: psFailExec })).rejects.toThrow(
    /could not verify containers stopped/,
  );

  // 4. down fails + compose ps & working-dir check return empty -> confirmed stopped, proceeds cleanly!
  const downFailEmptyExec = async (cmd: string | string[]) => {
    const argv = Array.isArray(cmd) ? cmd : [cmd];
    if (argv.includes("config") && argv.includes("--format")) {
      return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
    }
    if (argv.includes("down")) return { ok: false, code: 1, stdout: "", stderr: "network already removed" };
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  const emptyFreshDir = makeStack(true);
  await resetInstallDirForFresh(emptyFreshDir, { execFn: downFailEmptyExec, log: () => {}, warn: () => {} });
  expect(existsSync(join(emptyFreshDir, "config"))).toBe(false);

  const emptyUninstDir = makeStack(true);
  await runUninstall(emptyUninstDir, true, { execFn: downFailEmptyExec });
  expect(existsSync(join(emptyUninstDir, "config"))).toBe(false);

  // 5. Missing docker-compose.yml: aborts when label check finds running containers, proceeds when empty!
  const noComposeRunning = makeStack(false);
  const labelRunningExec = async (cmd: string | string[]) => {
    const argv = Array.isArray(cmd) ? cmd : [cmd];
    if (argv[1] === "ps" && argv.includes("label=com.docker.compose.project.working_dir")) {
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify({ id: "orphan-ctr-1", dir: noComposeRunning }) + "\n",
        stderr: "",
      };
    }
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  await expect(
    resetInstallDirForFresh(noComposeRunning, { execFn: labelRunningExec, log: () => {}, warn: () => {} }),
  ).rejects.toThrow(/docker-compose\.yml is missing/);
  await expect(runUninstall(noComposeRunning, true, { execFn: labelRunningExec })).rejects.toThrow(
    /docker-compose\.yml is missing/,
  );
  expect(existsSync(join(noComposeRunning, "state.json"))).toBe(true);

  const noComposeClean = makeStack(false);
  await runUninstall(noComposeClean, true, {
    execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
  });
  expect(existsSync(join(noComposeClean, "config"))).toBe(false);

  // 6. Symlinked parent directory (e.g. /home <-> /var/home): working-dir label check canonicalizes
  //    BOTH directions (invoked via symlink when container has realpath, AND invoked via realpath
  //    when container was originally started under the symlink alias), AND preserves trailing spaces!
  const aliasRoot = makeTempDir("arrstack-alias-");
  const realDir = join(aliasRoot, "real-stack");
  const linkDir = join(aliasRoot, "link-stack");
  mkdirSync(realDir, { recursive: true });
  writeFileSync(join(realDir, "state.json"), '{"storage_root":"/data"}');
  symlinkSync(realDir, linkDir);

  // Direction A: invoked via linkDir while container label holds realDir.
  await expect(
    resetInstallDirForFresh(linkDir, {
      log: () => {},
      warn: () => {},
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv[1] === "ps" && argv.includes("label=com.docker.compose.project.working_dir")) {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ id: "real-path-ctr", dir: realDir }),
            stderr: "",
          };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    }),
  ).rejects.toThrow(/project containers still exist/);

  // Direction B (reverse alias): invoked via realDir while container label holds linkDir!
  await expect(
    resetInstallDirForFresh(realDir, {
      log: () => {},
      warn: () => {},
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv[1] === "ps" && argv.includes("label=com.docker.compose.project.working_dir")) {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ id: "link-path-ctr", dir: linkDir }),
            stderr: "",
          };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    }),
  ).rejects.toThrow(/project containers still exist/);

  // Trailing-space preservation in JSON docker ps working_dir labels (via ensureStackStopped):
  const spaceReal = join(aliasRoot, "space-stack ");
  const spaceLink = join(aliasRoot, "space-link ");
  mkdirSync(spaceReal, { recursive: true });
  writeFileSync(join(spaceReal, "state.json"), '{"storage_root":"/data"}');
  symlinkSync(spaceReal, spaceLink);
  await expect(
    ensureStackStopped(spaceLink, {
      log: () => {},
      warn: () => {},
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv[1] === "ps" && argv.includes("label=com.docker.compose.project.working_dir")) {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ id: "space-path-ctr", dir: spaceReal }),
            stderr: "",
          };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    }),
  ).rejects.toThrow(/project containers still exist/);

  // 7. Malformed non-empty docker ps output fails closed instead of silently skipping!
  await expect(
    resetInstallDirForFresh(realDir, {
      log: () => {},
      warn: () => {},
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv[1] === "ps" && argv.includes("label=com.docker.compose.project.working_dir")) {
          return { ok: true, code: 0, stdout: "not-json-garbage\n", stderr: "" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    }),
  ).rejects.toThrow(/could not parse docker ps output/);

  // 8. Unreadable installDir (mode 0300: write+search, no read) removes known entries and marks readdir failure partial.
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    const noReadDir = makeTempDir("arrstack-noread-");
    mkdirSync(join(noReadDir, "config"), { recursive: true });
    writeFileSync(join(noReadDir, "state.json"), "{}");
    chmodSync(noReadDir, 0o300);
    restoreModes.push({ path: noReadDir, mode: 0o700 });

    const partialRes = await purgeInstallDirDetailed(noReadDir);
    expect(existsSync(join(noReadDir, "state.json"))).toBe(false);
    expect(existsSync(join(noReadDir, "config"))).toBe(false);
    expect(partialRes.partial).toBe(true);
    expect(partialRes.preserved).toContain(noReadDir);
  }
});

test("pinned-FD partial purge resists concurrent ancestor replacement with a symlink (external files untouched)", async () => {
  const root = makeTempDir("arrstack-ancestor-swap-");
  const installDir = join(root, "stack");
  const externalDir = join(root, "external");

  mkdirSync(join(installDir, "config", "bazarr", "provider_hub"), { recursive: true });
  mkdirSync(join(installDir, "config", "bazarr", "db"), { recursive: true });
  writeFileSync(join(installDir, "config", "bazarr", "provider_hub", "oci_owner_id"), "aabbccdd11223344\n");
  writeFileSync(join(installDir, "config", "bazarr", "db", "bazarr.db"), "internal-db");

  mkdirSync(join(externalDir, "db"), { recursive: true });
  writeFileSync(join(externalDir, "db", "bazarr.db"), "precious-external-db");

  const bazarrDir = join(installDir, "config", "bazarr");
  const movedBazarrDir = join(installDir, "config", "bazarr.moved");
  const targetDbDir = join(installDir, "config", "bazarr", "db");
  let swapped = false;

  const res = await purgeInstallDirDetailed(installDir, {
    preserveOciOwnerId: true,
    onBeforeRemoveChild: (logicalPath) => {
      // Right after config/bazarr has been opened & enumerated, replace
      // config/bazarr on disk with a symlink pointing to externalDir!
      if (!swapped && logicalPath === targetDbDir) {
        swapped = true;
        renameSync(bazarrDir, movedBazarrDir);
        symlinkSync(externalDir, bazarrDir);
      }
    },
  });

  expect(swapped).toBe(true);
  expect(res.partial).toBe(true);
  // External directory MUST remain completely untouched despite the ancestor swap!
  expect(readFileSync(join(externalDir, "db", "bazarr.db"), "utf-8")).toBe("precious-external-db");
  // The pinned FD operated solely on the original inode (now at bazarr.moved):
  // db/ was removed and provider_hub/oci_owner_id was preserved in place.
  expect(existsSync(join(movedBazarrDir, "db"))).toBe(false);
  expect(readFileSync(join(movedBazarrDir, "provider_hub", "oci_owner_id"), "utf-8").trim()).toBe("aabbccdd11223344");

  // Also verify unreadable (mode 0300) install root uses O_PATH FD pinning so
  // concurrent replacement of the install root itself cannot delete external files!
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    const oPathRoot = makeTempDir("arrstack-opath-swap-");
    const lockedStack = join(oPathRoot, "stack");
    const movedStack = join(oPathRoot, "stack.moved");
    const extTarget = join(oPathRoot, "external");

    mkdirSync(join(lockedStack, "config", "bazarr", "provider_hub"), { recursive: true });
    mkdirSync(join(lockedStack, "config", "bazarr", "db"), { recursive: true });
    writeFileSync(join(lockedStack, "state.json"), '{"old":true}');
    writeFileSync(join(lockedStack, "config", "bazarr", "provider_hub", "oci_owner_id"), "aabbccdd11223344\n");
    writeFileSync(join(lockedStack, "config", "bazarr", "db", "bazarr.db"), "internal-db");

    mkdirSync(join(extTarget, "config", "bazarr", "db"), { recursive: true });
    writeFileSync(join(extTarget, "state.json"), '{"external":true}');
    writeFileSync(join(extTarget, "config", "bazarr", "db", "bazarr.db"), "external-db-untouched");

    chmodSync(lockedStack, 0o300);
    restoreModes.push({ path: lockedStack, mode: 0o700 });
    restoreModes.push({ path: movedStack, mode: 0o700 });

    let rootSwapped = false;
    const oPathRes = await purgeInstallDirDetailed(lockedStack, {
      preserveOciOwnerId: true,
      onBeforeRemoveChild: (logicalPath) => {
        if (!rootSwapped && logicalPath === join(lockedStack, "state.json")) {
          rootSwapped = true;
          renameSync(lockedStack, movedStack);
          symlinkSync(extTarget, lockedStack);
        }
      },
    });

    chmodSync(movedStack, 0o700);
    expect(rootSwapped).toBe(true);
    expect(oPathRes.partial).toBe(true);
    // External directory MUST remain completely untouched despite root replacement!
    expect(readFileSync(join(extTarget, "state.json"), "utf-8")).toBe('{"external":true}');
    expect(readFileSync(join(extTarget, "config", "bazarr", "db", "bazarr.db"), "utf-8")).toBe("external-db-untouched");
    // Original inode (now movedStack) had state.json and db removed, oci_owner_id preserved!
    expect(existsSync(join(movedStack, "state.json"))).toBe(false);
    expect(existsSync(join(movedStack, "config", "bazarr", "db"))).toBe(false);
    expect(readFileSync(join(movedStack, "config", "bazarr", "provider_hub", "oci_owner_id"), "utf-8").trim()).toBe("aabbccdd11223344");
  }
});

test("resetInstallDirForFresh and runUninstall --purge abort if installDir is replaced during Docker teardown before purge begins, while still allowing legitimate directory aliases", async () => {
  const makeSwapFixture = () => {
    const root = makeTempDir("arrstack-teardown-swap-");
    const stackDir = join(root, "stack");
    const movedDir = join(root, "stack.moved");
    const extDir = join(root, "external");

    mkdirSync(join(stackDir, "config", "sonarr"), { recursive: true });
    writeFileSync(join(stackDir, "docker-compose.yml"), "services:\n  sonarr:\n    image: x\n");
    writeFileSync(join(stackDir, "config", "sonarr", "config.xml"), "<Internal/>");
    writeState(stackDir, {
      schema_version: 1,
      installer_version: "1.2.3",
      install_dir: stackDir,
      storage_root: "/data",
      extra_paths: [],
      admin: { username: "admin" },
      services_enabled: ["sonarr"],
      gpu: { vendor: "none" },
      remote_access: { mode: "none" },
      local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
      vpn: { enabled: false },
      timezone: "UTC",
      puid: 1000,
      pgid: 1000,
      subtitle_languages: ["en"],
      api_keys: {},
      secrets: {},
    });

    mkdirSync(join(extDir, "config", "bazarr", "provider_hub"), { recursive: true });
    writeFileSync(join(extDir, "state.json"), '{"victim":true}');
    writeFileSync(join(extDir, "config", "bazarr", "provider_hub", "oci_owner_id"), "deadbeef01234567\n");

    return { stackDir, movedDir, extDir };
  };

  // Case 1: resetInstallDirForFresh aborts if stackDir is swapped during `docker compose down`!
  const f1 = makeSwapFixture();
  const ociCalls1: string[][] = [];
  await expect(
    resetInstallDirForFresh(f1.stackDir, {
      log: () => {},
      warn: () => {},
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv.includes("down")) {
          renameSync(f1.stackDir, f1.movedDir);
          symlinkSync(f1.extDir, f1.stackDir);
          return { ok: true, code: 0, stdout: "", stderr: "" };
        }
        if (argv.includes("label=bazarr-plus.managed=true")) {
          ociCalls1.push(argv);
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    }),
  ).rejects.toThrow(/changed identity during teardown/);
  expect(ociCalls1).toHaveLength(0);
  expect(readFileSync(join(f1.extDir, "state.json"), "utf-8")).toBe('{"victim":true}');

  // Case 2: runUninstall --purge also aborts if stackDir is swapped during `docker compose down`!
  const f2 = makeSwapFixture();
  const ociCalls2: string[][] = [];
  await expect(
    runUninstall(f2.stackDir, true, {
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv.includes("down")) {
          renameSync(f2.stackDir, f2.movedDir);
          symlinkSync(f2.extDir, f2.stackDir);
          return { ok: true, code: 0, stdout: "", stderr: "" };
        }
        if (argv.includes("label=bazarr-plus.managed=true")) {
          ociCalls2.push(argv);
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    }),
  ).rejects.toThrow(/changed identity during teardown/);
  expect(ociCalls2).toHaveLength(0);
  expect(readFileSync(join(f2.extDir, "state.json"), "utf-8")).toBe('{"victim":true}');

  // Case 3: Legitimate installation-directory alias (e.g. /home <-> /var/home) succeeds cleanly
  // for BOTH resetInstallDirForFresh AND runUninstall --purge!
  const aliasRoot = makeTempDir("arrstack-alias-ok-");
  const realStack = join(aliasRoot, "real-stack");
  const aliasStack = join(aliasRoot, "alias-stack");
  mkdirSync(join(realStack, "config", "sonarr"), { recursive: true });
  writeFileSync(join(realStack, "state.json"), '{"storage_root":"/data"}');
  writeFileSync(join(realStack, "config", "sonarr", "config.xml"), "<Config/>");
  symlinkSync(realStack, aliasStack);

  const aliasRes = await resetInstallDirForFresh(aliasStack, {
    log: () => {},
    warn: () => {},
    execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
  });
  expect(aliasRes.partial).toBe(false);
  expect(existsSync(join(realStack, "state.json"))).toBe(false);
  expect(existsSync(join(realStack, "config"))).toBe(false);

  mkdirSync(join(realStack, "config", "sonarr"), { recursive: true });
  writeFileSync(join(realStack, "config", "sonarr", "config.xml"), "<Config/>");
  writeState(realStack, {
    schema_version: 1,
    installer_version: "1.2.3",
    install_dir: aliasStack,
    storage_root: join(aliasRoot, "media"),
    extra_paths: [],
    admin: { username: "admin" },
    services_enabled: ["sonarr"],
    gpu: { vendor: "none" },
    remote_access: { mode: "none" },
    local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
    vpn: { enabled: false },
    timezone: "UTC",
    puid: 1000,
    pgid: 1000,
    subtitle_languages: ["en"],
    api_keys: {},
    secrets: {},
  });
  await runUninstall(aliasStack, true, {
    execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
  });
  expect(existsSync(join(realStack, "state.json"))).toBe(false);
  expect(existsSync(join(realStack, "config"))).toBe(false);
});

test("resetInstallDirForFresh returns empty no-op immediately without Docker calls when installDir is missing", async () => {
  const root = makeTempDir("arrstack-missing-root-");
  const missingDir = join(root, "does-not-exist");
  let execCalls = 0;

  const res = await resetInstallDirForFresh(missingDir, {
    log: () => {},
    warn: () => {},
    execFn: async () => {
      execCalls += 1;
      // Even if something appeared concurrently, resetInstallDirForFresh must
      // already have returned before invoking Docker or entering cleanup.
      mkdirSync(missingDir, { recursive: true });
      writeFileSync(join(missingDir, "state.json"), '{"late":true}');
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });

  expect(execCalls).toBe(0);
  expect(res.removed).toEqual([]);
  expect(res.preserved).toEqual([]);
  expect(res.partial).toBe(false);
  expect(existsSync(missingDir)).toBe(false);
});

test("resetInstallDirForFresh and runUninstall --purge refuse destructive purge when storage_root or extra_paths overlaps a purge target", async () => {
  const root = makeTempDir("arrstack-media-overlap-");
  const stackDir = join(root, "stack");
  const nestedMedia = join(stackDir, "config", "media-storage");
  mkdirSync(nestedMedia, { recursive: true });
  writeFileSync(join(nestedMedia, "movie.mkv"), "precious-media");
  writeFileSync(join(stackDir, "docker-compose.yml"), "services:\n  sonarr:\n    image: x\n");
  writeState(stackDir, {
    schema_version: 1,
    installer_version: "1.2.3",
    install_dir: stackDir,
    storage_root: nestedMedia,
    extra_paths: [],
    admin: { username: "admin" },
    services_enabled: ["sonarr"],
    gpu: { vendor: "none" },
    remote_access: { mode: "none" },
    local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
    vpn: { enabled: false },
    timezone: "UTC",
    puid: 1000,
    pgid: 1000,
    subtitle_languages: ["en"],
    api_keys: {},
    secrets: {},
  });

  let dockerCalls = 0;
  const countExec = async () => {
    dockerCalls += 1;
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };

  await expect(
    resetInstallDirForFresh(stackDir, { execFn: countExec, log: () => {}, warn: () => {} }),
  ).rejects.toThrow(/falls inside purge target/);
  await expect(runUninstall(stackDir, true, { execFn: countExec })).rejects.toThrow(
    /falls inside purge target/,
  );

  // Also check extra_paths overlapping caddy/ via a symlink alias!
  const extAlias = join(root, "caddy-alias");
  mkdirSync(join(stackDir, "caddy"), { recursive: true });
  symlinkSync(join(stackDir, "caddy"), extAlias);
  writeState(stackDir, {
    schema_version: 1,
    installer_version: "1.2.3",
    install_dir: stackDir,
    storage_root: join(stackDir, "data"),
    extra_paths: [join(extAlias, "movies")],
    admin: { username: "admin" },
    services_enabled: ["sonarr"],
    gpu: { vendor: "none" },
    remote_access: { mode: "none" },
    local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
    vpn: { enabled: false },
    timezone: "UTC",
    puid: 1000,
    pgid: 1000,
    subtitle_languages: ["en"],
    api_keys: {},
    secrets: {},
  });

  await expect(
    resetInstallDirForFresh(stackDir, { execFn: countExec, log: () => {}, warn: () => {} }),
  ).rejects.toThrow(/falls inside purge target/);
  await expect(runUninstall(stackDir, true, { execFn: countExec })).rejects.toThrow(
    /falls inside purge target/,
  );

  expect(dockerCalls).toBe(0);
  expect(readFileSync(join(nestedMedia, "movie.mkv"), "utf-8")).toBe("precious-media");
  expect(existsSync(join(stackDir, "state.json"))).toBe(true);
});

test("findMediaPurgeConflict and resetInstallDirForFresh catch relative and tilde media paths regardless of process.cwd()", async () => {
  const root = makeTempDir("arrstack-rel-media-");
  const stackDir = join(root, "my-stack");
  const otherCwd = makeTempDir("arrstack-other-cwd-");
  mkdirSync(join(stackDir, "config", "media"), { recursive: true });
  writeFileSync(join(stackDir, "config", "media", "episode.mkv"), "keep-me");
  writeFileSync(
    join(stackDir, "state.json"),
    JSON.stringify({ storage_root: "./config/media", extra_paths: [] }),
  );

  // Unit check: relative path resolves against installDir even when cwd is elsewhere.
  const prevCwd = process.cwd();
  try {
    process.chdir(otherCwd);
    expect(findMediaPurgeConflict(stackDir, ["./config/media"])).toContain("falls inside purge target");
    expect(
      findMediaPurgeConflict(join(homedir(), "arrstack"), ["~/arrstack/config/media"]),
    ).toContain("falls inside purge target");

    let dockerCalls = 0;
    await expect(
      resetInstallDirForFresh(stackDir, {
        log: () => {},
        warn: () => {},
        execFn: async () => {
          dockerCalls += 1;
          return { ok: true, code: 0, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toThrow(/falls inside purge target/);
    expect(dockerCalls).toBe(0);
    expect(readFileSync(join(stackDir, "config", "media", "episode.mkv"), "utf-8")).toBe("keep-me");
  } finally {
    process.chdir(prevCwd);
  }
});

test("resetInstallDirForFresh fails closed with ZERO Docker calls when existing state.json is corrupt, missing storage_root, unreadable, or a symlink", async () => {
  let dockerCalls = 0;
  const countExec = async () => {
    dockerCalls += 1;
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };

  // Case 1: Malformed JSON state.json
  const badJsonDir = makeTempDir("arrstack-badjson-");
  mkdirSync(join(badJsonDir, "config", "media"), { recursive: true });
  writeFileSync(join(badJsonDir, "config", "media", "film.mkv"), "precious");
  writeFileSync(join(badJsonDir, "state.json"), "{truncated");
  await expect(
    resetInstallDirForFresh(badJsonDir, { execFn: countExec, log: () => {}, warn: () => {} }),
  ).rejects.toThrow(/not valid JSON/);
  expect(readFileSync(join(badJsonDir, "config", "media", "film.mkv"), "utf-8")).toBe("precious");

  // Case 2: Valid JSON object missing storage_root
  const missingRootFieldDir = makeTempDir("arrstack-nostorageroot-");
  mkdirSync(join(missingRootFieldDir, "config"), { recursive: true });
  writeFileSync(join(missingRootFieldDir, "state.json"), "{}");
  await expect(
    resetInstallDirForFresh(missingRootFieldDir, { execFn: countExec, log: () => {}, warn: () => {} }),
  ).rejects.toThrow(/missing a valid storage_root/);

  // Case 3: Symlinked state.json
  const symStateRoot = makeTempDir("arrstack-symstate-");
  const symStack = join(symStateRoot, "stack");
  const extState = join(symStateRoot, "external-state.json");
  mkdirSync(symStack, { recursive: true });
  writeFileSync(extState, JSON.stringify({ storage_root: "/data" }));
  symlinkSync(extState, join(symStack, "state.json"));
  await expect(
    resetInstallDirForFresh(symStack, { execFn: countExec, log: () => {}, warn: () => {} }),
  ).rejects.toThrow(/could not safely read/);

  // Case 4: Unreadable (mode 000) state.json
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    const lockedDir = makeTempDir("arrstack-lockedstate-");
    const lockedState = join(lockedDir, "state.json");
    writeFileSync(lockedState, JSON.stringify({ storage_root: "/data" }));
    chmodSync(lockedState, 0o000);
    restoreModes.push({ path: lockedState, mode: 0o600 });
    await expect(
      resetInstallDirForFresh(lockedDir, { execFn: countExec, log: () => {}, warn: () => {} }),
    ).rejects.toThrow(/could not safely read/);
  }

  expect(dockerCalls).toBe(0);
});

test("purgeInstallDirDetailed only unlinks regular files matching STATE_TMP_FILE_RE and preserves unexpected directories and symlinks", async () => {
  const root = makeTempDir("arrstack-tmp-dir-");
  const dir = join(root, "stack");
  const extTarget = join(root, "external-target.txt");
  mkdirSync(dir, { recursive: true });
  writeFileSync(extTarget, "do-not-touch");

  const tmpFile = join(dir, ".state.json.123.0123456789abcdef.tmp");
  const tmpDir = join(dir, ".state.json.456.fedcba9876543210.tmp");
  const tmpLink = join(dir, ".state.json.789.0123456789abcdef.tmp");
  writeFileSync(tmpFile, "stale-temp");
  mkdirSync(join(tmpDir, "media"), { recursive: true });
  writeFileSync(join(tmpDir, "media", "video.mkv"), "do-not-delete");
  symlinkSync(extTarget, tmpLink);

  const res = await purgeInstallDirDetailed(dir);
  expect(existsSync(tmpFile)).toBe(false);
  expect(res.removed).toContain(tmpFile);
  expect(res.partial).toBe(true);
  expect(res.preserved).toContain(tmpDir);
  expect(res.preserved).toContain(tmpLink);
  expect(lstatSync(tmpLink).isSymbolicLink()).toBe(true);
  expect(readlinkSync(tmpLink)).toBe(extTarget);
  expect(readFileSync(join(tmpDir, "media", "video.mkv"), "utf-8")).toBe("do-not-delete");
  expect(readFileSync(extTarget, "utf-8")).toBe("do-not-touch");
});

test("media validators reject empty/padded strings and Compose '$' interpolation, and runUninstall fails closed on corrupt/symlinked/unreadable state.json with 0 Docker calls", async () => {
  // Blank, whitespace-only, padded, colon, control-char (C0/DEL/C1/U+2028/U+2029), and '$' interpolated paths must all be rejected!
  for (const bad of [
    "",
    "   ",
    " /mnt/media",
    "/mnt/media ",
    "/srv/${STACK}/config/media",
    "$HOME/arrstack/data",
    "/srv/disk:1/media",
    "/srv/media\u007fbad",
    "/srv/media\u0085bad",
    "/srv/media\u2028bad",
    "/srv/media\u2029bad",
    "/srv/media\ufffebad",
    "/srv/media\uffffbad",
  ]) {
    expect(validateAbsoluteMediaPaths([bad])).not.toBeNull();
    expect(findMediaPurgeConflict("/srv/arrstack", [bad])).not.toBeNull();
  }
  for (const badInstall of [
    "",
    "   ",
    " /srv/arrstack",
    "/srv/arrstack ",
    "/srv/$STACK",
    "/srv/disk:1",
    "/srv/bad\u007f",
    "/srv/bad\u0085",
    "/srv/bad\u2028",
    "/srv/bad\u2029",
    "/srv/bad\ufffe",
    "/srv/bad\uffff",
  ]) {
    expect(validateInstallDirPath(badInstall)).not.toBeNull();
  }
  expect(validateInstallDirPath("/srv/arrstack")).toBeNull();
  expect(validateAbsoluteMediaPaths(["/mnt/media"])).toBeNull();
  expect(findMediaPurgeConflict("/srv/arrstack", ["/mnt/media"])).toBeNull();

  // Persisted state with blank extra_paths or '$' interpolation must fail closed on --fresh and uninstall --purge.
  const badStack = makeTempDir("arrstack-interp-");
  writeFileSync(
    join(badStack, "state.json"),
    JSON.stringify({ storage_root: "/srv/${STACK}/config/media", extra_paths: [] }),
  );
  let dockerCalls = 0;
  const countExec = async () => {
    dockerCalls += 1;
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  await expect(
    resetInstallDirForFresh(badStack, { execFn: countExec, log: () => {}, warn: () => {} }),
  ).rejects.toThrow(/variable interpolation/);

  writeFileSync(
    join(badStack, "state.json"),
    JSON.stringify({ storage_root: "/mnt/media", extra_paths: ["   "] }),
  );
  await expect(
    resetInstallDirForFresh(badStack, { execFn: countExec, log: () => {}, warn: () => {} }),
  ).rejects.toThrow(/invalid blank or whitespace-padded/);

  // runUninstall --purge must also fail closed on malformed, symlinked, or mode-000 state.json with 0 Docker calls!
  const uninstBad = makeTempDir("arrstack-uninst-bad-");
  writeFileSync(join(uninstBad, "state.json"), "{truncated");
  await expect(runUninstall(uninstBad, true, { execFn: countExec })).rejects.toThrow(/Cannot load/);

  const uninstSymRoot = makeTempDir("arrstack-uninst-sym-");
  const uninstSym = join(uninstSymRoot, "stack");
  const extStateDir = join(uninstSymRoot, "ext");
  mkdirSync(uninstSym, { recursive: true });
  mkdirSync(extStateDir, { recursive: true });
  // Write a COMPLETE schema-valid State so rejection proves symlink refusal
  // rather than schema-validation failure on an incomplete fixture.
  writeState(extStateDir, {
    schema_version: 1,
    installer_version: "1.2.3",
    install_dir: uninstSym,
    storage_root: "/data",
    extra_paths: [],
    admin: { username: "admin" },
    services_enabled: ["sonarr"],
    gpu: { vendor: "none" },
    remote_access: { mode: "none" },
    local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
    vpn: { enabled: false },
    timezone: "UTC",
    puid: 1000,
    pgid: 1000,
    subtitle_languages: ["en"],
    api_keys: {},
    secrets: {},
  });
  symlinkSync(join(extStateDir, "state.json"), join(uninstSym, "state.json"));
  await expect(runUninstall(uninstSym, true, { execFn: countExec })).rejects.toThrow(
    /refusing symlink|symlink/i,
  );

  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    const uninstLocked = makeTempDir("arrstack-uninst-locked-");
    const lockedPath = join(uninstLocked, "state.json");
    writeFileSync(lockedPath, JSON.stringify({ storage_root: "/data" }));
    chmodSync(lockedPath, 0o000);
    restoreModes.push({ path: lockedPath, mode: 0o600 });
    await expect(runUninstall(uninstLocked, true, { execFn: countExec })).rejects.toThrow(/permission denied/);
  }
  expect(dockerCalls).toBe(0);
});

test("destructive teardown aborts BEFORE docker compose down --remove-orphans when another project shares the Compose project name or lacks working_dir", async () => {
  const dir = makeTempDir("arrstack-proj-collide-");
  mkdirSync(join(dir, "config", "sonarr"), { recursive: true });
  writeFileSync(join(dir, "docker-compose.yml"), "services:\n  sonarr:\n    image: x\n");
  writeState(dir, {
    schema_version: 1,
    installer_version: "1.2.3",
    install_dir: dir,
    storage_root: "/data",
    extra_paths: [],
    admin: { username: "admin" },
    services_enabled: ["sonarr"],
    gpu: { vendor: "none" },
    remote_access: { mode: "none" },
    local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
    vpn: { enabled: false },
    timezone: "UTC",
    puid: 1000,
    pgid: 1000,
    subtitle_languages: ["en"],
    api_keys: {},
    secrets: {},
  });

  for (const badRecord of [
    { id: "foreign111111111111", dir: "/srv/other-arrstack" },
    { id: "missing222222222222", dir: "" },
  ]) {
    let downCalled = false;
    const collideExec = async (cmd: string | string[]) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv[1] === "ps" && argv.includes("label=com.docker.compose.project=arrstack")) {
        return { ok: true, code: 0, stdout: JSON.stringify(badRecord) + "\n", stderr: "" };
      }
      if (argv.includes("down")) downCalled = true;
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };

    await expect(
      resetInstallDirForFresh(dir, { execFn: collideExec, log: () => {}, warn: () => {} }),
    ).rejects.toThrow(/different or unknown working directory/);
    await expect(runUninstall(dir, true, { execFn: collideExec })).rejects.toThrow(
      /different or unknown working directory/,
    );
    expect(downCalled).toBe(false);
    expect(existsSync(join(dir, "state.json"))).toBe(true);
  }
});

test("findMediaPurgeConflict catches symlinked derived media subdirectories pointing into purge targets", async () => {
  const root = makeTempDir("arrstack-derived-sym-");
  const stackDir = join(root, "stack");
  const storageDir = join(root, "storage");
  const hiddenLibrary = join(stackDir, "config", "library");

  mkdirSync(hiddenLibrary, { recursive: true });
  mkdirSync(storageDir, { recursive: true });
  writeFileSync(join(hiddenLibrary, "sentinel-movie.mkv"), "do-not-delete");
  symlinkSync(hiddenLibrary, join(storageDir, "media"));
  writeState(stackDir, {
    schema_version: 1,
    installer_version: "1.2.3",
    install_dir: stackDir,
    storage_root: storageDir,
    extra_paths: [],
    admin: { username: "admin" },
    services_enabled: ["sonarr"],
    gpu: { vendor: "none" },
    remote_access: { mode: "none" },
    local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
    vpn: { enabled: false },
    timezone: "UTC",
    puid: 1000,
    pgid: 1000,
    subtitle_languages: ["en"],
    api_keys: {},
    secrets: {},
  });

  const derivedMsg = findMediaPurgeConflict(stackDir, [storageDir]);
  expect(derivedMsg).toContain("Derived media subdirectory");
  expect(derivedMsg).toContain("falls inside purge target");

  let dockerCalls = 0;
  const countExec = async () => {
    dockerCalls += 1;
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  await expect(
    resetInstallDirForFresh(stackDir, { execFn: countExec, log: () => {}, warn: () => {} }),
  ).rejects.toThrow(/falls inside purge target/);
  await expect(runUninstall(stackDir, true, { execFn: countExec })).rejects.toThrow(
    /falls inside purge target/,
  );
  expect(dockerCalls).toBe(0);
  expect(readFileSync(join(hiddenLibrary, "sentinel-movie.mkv"), "utf-8")).toBe("do-not-delete");

  // Also verify an inaccessible (mode 000) storage_root fails closed instead of
  // falling back to lexical comparison and concealing a derived symlink!
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    chmodSync(storageDir, 0o000);
    restoreModes.push({ path: storageDir, mode: 0o700 });
    expect(findMediaPurgeConflict(stackDir, [storageDir])).toContain("Cannot verify media path");
    await expect(
      resetInstallDirForFresh(stackDir, { execFn: countExec, log: () => {}, warn: () => {} }),
    ).rejects.toThrow(/Cannot verify media path/);
    await expect(runUninstall(stackDir, true, { execFn: countExec })).rejects.toThrow(
      /Cannot verify media path/,
    );
    expect(dockerCalls).toBe(0);
  }
});

test("resetInstallDirForFresh and runUninstall --purge reject invalid installDir (':' or '$') with ZERO Docker calls and zero deletions", async () => {
  const root = makeTempDir("arrstack-bad-instdir-");
  for (const badName of ["stack:1", "stack$bad"]) {
    const badDir = join(root, badName);
    mkdirSync(join(badDir, "config", "sonarr"), { recursive: true });
    writeFileSync(join(badDir, "config", "sonarr", "config.xml"), "<Keep/>");
    writeState(badDir, {
      schema_version: 1,
      installer_version: "1.2.3",
      install_dir: badDir,
      storage_root: "/mnt/media",
      extra_paths: [],
      admin: { username: "admin" },
      services_enabled: ["sonarr"],
      gpu: { vendor: "none" },
      remote_access: { mode: "none" },
      local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
      vpn: { enabled: false },
      timezone: "UTC",
      puid: 1000,
      pgid: 1000,
      subtitle_languages: ["en"],
      api_keys: {},
      secrets: {},
    });

    let dockerCalls = 0;
    const countExec = async () => {
      dockerCalls += 1;
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };

    await expect(
      resetInstallDirForFresh(badDir, { execFn: countExec, log: () => {}, warn: () => {} }),
    ).rejects.toThrow(/Install directory path/);
    await expect(runUninstall(badDir, true, { execFn: countExec })).rejects.toThrow(
      /Install directory path/,
    );
    expect(dockerCalls).toBe(0);
    expect(existsSync(join(badDir, "state.json"))).toBe(true);
    expect(readFileSync(join(badDir, "config", "sonarr", "config.xml"), "utf-8")).toBe("<Keep/>");
  }
});

test("assertNoForeignProjectContainers covers config failure, ps failure, malformed JSON, and own-container pass cases (direct + symlink alias)", async () => {
  const root = makeTempDir("arrstack-guard-direct-");
  const realDir = join(root, "real-stack");
  const aliasDir = join(root, "alias-stack");
  mkdirSync(realDir, { recursive: true });
  writeFileSync(join(realDir, "docker-compose.yml"), "services:\n  sonarr:\n    image: x\n");
  symlinkSync(realDir, aliasDir);

  // 1. docker compose config failure -> fails closed
  await expect(
    assertNoForeignProjectContainers(
      realDir,
      async () => ({ ok: false, code: 1, stdout: "", stderr: "invalid compose yaml" }),
      "test-op",
    ),
  ).rejects.toThrow(/could not verify Compose project ownership/);

  // 2. docker ps failure -> fails closed
  await expect(
    assertNoForeignProjectContainers(
      realDir,
      async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        return { ok: false, code: 1, stdout: "", stderr: "daemon unreachable" };
      },
      "test-op",
    ),
  ).rejects.toThrow(/could not inspect containers/);

  // 3. malformed non-JSON line -> fails closed
  await expect(
    assertNoForeignProjectContainers(
      realDir,
      async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        return { ok: true, code: 0, stdout: "not-json\n", stderr: "" };
      },
      "test-op",
    ),
  ).rejects.toThrow(/could not parse docker ps output/);

  // 4. Own container matching realDir directly AND matching via symlink aliasDir both PASS!
  for (const labelDir of [realDir, aliasDir]) {
    await expect(
      assertNoForeignProjectContainers(
        realDir,
        async (cmd) => {
          const argv = Array.isArray(cmd) ? cmd : [cmd];
          if (argv.includes("config") && argv.includes("--format")) {
            return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
          }
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ id: "own1234567890", dir: labelDir }) + "\n",
            stderr: "",
          };
        },
        "test-op",
      ),
    ).resolves.toBeUndefined();
  }
});

test("findMountedPurgeConflict and purgeInstallDirDetailed refuse and stop at mount boundaries (including same-filesystem bind mounts and spaces)", async () => {
  const root = makeTempDir("arrstack-mount-guard-");
  const stackDir = join(root, "My Stack");
  mkdirSync(join(stackDir, "config", "mounted-sub"), { recursive: true });
  writeFileSync(join(stackDir, "config", "mounted-sub", "keep.txt"), "external-bind-data");
  writeFileSync(join(stackDir, "config", "normal.txt"), "removable");

  // 1. Pre-flight mountinfo check catches octal-escaped space paths (\040) under config/
  const escapedTarget = join(stackDir, "config", "mounted-sub").replace(/ /g, "\\040");
  const fakeMountInfo = `101 45 0:37 /ext ${escapedTarget} rw,relatime - ext4 /dev/sda1 rw\n`;
  expect(findMountedPurgeConflict(stackDir, fakeMountInfo)).toContain("mounted path");
  expect(findMountedPurgeConflict(stackDir, "45 1 0:37 /root / rw - ext4 /dev/sda1 rw\n")).toBeNull();

  // Also catches randomized state.json temporary-file mount points BEFORE deleting state.json
  const tmpStateMount = join(stackDir, ".state.json.1234.0123456789abcdef.tmp").replace(/ /g, "\\040");
  const fakeTmpMountInfo = `102 45 0:37 /ext ${tmpStateMount} rw,relatime - ext4 /dev/sda1 rw\n`;
  writeFileSync(join(stackDir, "state.json"), '{"keep":true}');
  expect(findMountedPurgeConflict(stackDir, fakeTmpMountInfo)).toContain("state temporary file");
  await expect(
    purgeInstallDirDetailed(stackDir, { mountInfoText: fakeTmpMountInfo }),
  ).rejects.toThrow(/state temporary file/);
  expect(existsSync(join(stackDir, "state.json"))).toBe(true);

  // purgeInstallDirDetailed aborts BEFORE deleting anything when mountinfo reports a nested mount
  await expect(
    purgeInstallDirDetailed(stackDir, { mountInfoText: fakeMountInfo }),
  ).rejects.toThrow(/mounted path/);
  expect(existsSync(join(stackDir, "config", "normal.txt"))).toBe(true);
  expect(existsSync(join(stackDir, "config", "mounted-sub", "keep.txt"))).toBe(true);

  // 2. Even if a same-filesystem bind mount appears concurrently after preflight,
  //    per-FD mount ID comparison stops traversal and preserves mounted-sub intact.
  const mountedLogical = join(stackDir, "config", "mounted-sub");
  const res = await purgeInstallDirDetailed(stackDir, {
    mountInfoText: "45 1 0:37 /root / rw - ext4 /dev/sda1 rw\n",
    getFdMountId: (_fd, logicalPath) => (logicalPath === mountedLogical ? 999 : 45),
  });
  expect(res.partial).toBe(true);
  expect(res.preserved).toContain(mountedLogical);
  expect(res.preservedReasons).toContainEqual({ path: mountedLogical, reason: "mount_boundary" });
  expect(existsSync(join(stackDir, "config", "normal.txt"))).toBe(false);
  expect(readFileSync(join(stackDir, "config", "mounted-sub", "keep.txt"), "utf-8")).toBe(
    "external-bind-data",
  );
});

test("findMediaPurgeConflict and validators reject '..' traversal segments before symlink normalization and classifyFreshPartialPurge allows only benign Caddy autosave leftovers", () => {
  const root = makeTempDir("arrstack-dotdot-");
  const stackDir = join(root, "arrstack");
  const outside = join(root, "outside");
  mkdirSync(join(stackDir, "config", "secret"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  // Symlink outside/link -> stackDir/config/secret: lexical path.resolve(outside/link/..)
  // would look like outside, whereas kernel resolution lands in stackDir/config!
  symlinkSync(join(stackDir, "config", "secret"), join(outside, "link"));

  const traversalMedia = `${outside}/link/../media`;
  expect(validateAbsoluteMediaPaths([traversalMedia])).toContain("'..'");
  expect(findMediaPurgeConflict(stackDir, [traversalMedia])).toContain("'..'");
  expect(validateInstallDirPath("relative/dir", { requireAbsolute: true })).toContain("absolute path");
  expect(validateInstallDirPath(`${outside}/link/../stack`)).toContain("'..'");

  // Partial purge classification for --fresh:
  const caddyFile = join(stackDir, "config", "caddy", "caddy", "autosave.json");
  const caddyOnly = classifyFreshPartialPurge(
    {
      partial: true,
      preserved: [caddyFile],
      preservedReasons: [{ path: caddyFile, reason: "permission" }],
      ownerIdPreserved: false,
    },
    stackDir,
  );
  expect(caddyOnly.action).toBe("warn_caddy_only");

  // Mount boundary (even under config/caddy/caddy) MUST abort
  const caddyMount = classifyFreshPartialPurge(
    {
      partial: true,
      preserved: [caddyFile],
      preservedReasons: [{ path: caddyFile, reason: "mount_boundary" }],
      ownerIdPreserved: false,
    },
    stackDir,
  );
  expect(caddyMount.action).toBe("abort");

  // Non-Caddy leftover or preserved oci_owner_id MUST abort, with shell-quoted custom --install-dir
  const customDir = join(root, "bob's stack");
  const dbLeftover = classifyFreshPartialPurge(
    {
      partial: true,
      preserved: [join(customDir, "config", "sonarr", "sonarr.db")],
      preservedReasons: [{ path: join(customDir, "config", "sonarr", "sonarr.db"), reason: "permission" }],
      ownerIdPreserved: false,
    },
    customDir,
  );
  expect(dbLeftover.action).toBe("abort");
  if (dbLeftover.action === "abort") {
    expect(dbLeftover.message).toContain("--install-dir");
    expect(dbLeftover.message).toContain(`bob'\\''s stack/config'`);
    expect(dbLeftover.message).toContain(`before running: arrstack install --install-dir '`);
  }
});

test("end-to-end non-traversable config/caddy/caddy (0000) classifies as warn_caddy_only on purge and is tolerated by prepareCaddyAutosaveDir while symlinks still abort", async () => {
  const root = makeTempDir("arrstack-caddy-0000-");
  const stackDir = join(root, "arrstack");
  const caddyCfg = join(stackDir, "config", "caddy");
  const caddyAuto = join(caddyCfg, "caddy");
  mkdirSync(caddyAuto, { recursive: true });
  writeFileSync(join(caddyAuto, "autosave.json"), "{}");
  writeFileSync(join(stackDir, "config", "sonarr.txt"), "removable");

  // Symlink at config/caddy/caddy MUST still abort prepareCaddyAutosaveDir with UnsafePathError
  const symStack = join(root, "sym-stack");
  const symCaddyCfg = join(symStack, "config", "caddy");
  const outsideTarget = join(root, "outside-target");
  mkdirSync(symCaddyCfg, { recursive: true });
  mkdirSync(outsideTarget, { recursive: true });
  symlinkSync(outsideTarget, join(symCaddyCfg, "caddy"));
  expect(() => prepareCaddyAutosaveDir(symStack, symCaddyCfg, 1000, 1000)).toThrow(UnsafePathError);

  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    chmodSync(caddyAuto, 0o000);
    restoreModes.push({ path: caddyAuto, mode: 0o700 });

    // 1. Real purge hits EACCES on non-traversable config/caddy/caddy, deletes sibling files,
    //    and classifies as warn_caddy_only.
    const purgeRes = await purgeInstallDirDetailed(stackDir);
    expect(purgeRes.partial).toBe(true);
    expect(existsSync(join(stackDir, "config", "sonarr.txt"))).toBe(false);
    const disp = classifyFreshPartialPurge({ ...purgeRes, ownerIdPreserved: false }, stackDir);
    expect(disp.action).toBe("warn_caddy_only");

    // 2. Step 7 prepareCaddyAutosaveDir tolerates the existing 0000 real directory with an
    //    accurate warning (mode 0000 / chmod 700 for non-root owner) instead of aborting.
    const warnings: string[] = [];
    expect(() =>
      prepareCaddyAutosaveDir(stackDir, caddyCfg, 1000, 1000, {
        warn: (_step, msg) => warnings.push(msg),
      }),
    ).not.toThrow();
    expect(warnings.some((w) => w.includes("mode 0000") && w.includes("chmod 700"))).toBe(true);

    // 3. Strict chownDirNoFollow propagates EPERM on non-root chown to uid 0, and
    //    prepareCaddyAutosaveDir catches that EPERM and emits the chown warning (NOT chmod 700).
    chmodSync(caddyAuto, 0o700);
    let strictErr: any;
    try {
      chownDirNoFollow(stackDir, caddyAuto, 0, 0, { strict: true });
    } catch (err) {
      strictErr = err;
    }
    expect(strictErr?.code).toBe("EPERM");
    const chownWarnings: string[] = [];
    expect(() =>
      prepareCaddyAutosaveDir(stackDir, caddyCfg, 0, 0, {
        warn: (_step, msg) => chownWarnings.push(msg),
      }),
    ).not.toThrow();
    const expectedUid = process.getuid();
    expect(chownWarnings).toEqual([
      `Could not chown ${caddyAuto} to 0:0 (owner uid ${expectedUid}, mode 0700). ` +
        `Optional: sudo chown 0:0 ${shellQuote(caddyAuto)}`,
    ]);
  }
});
