import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { purgeInstallDir, resetInstallDirForFresh } from "../../src/usecase/cleanup.js";
import { runUninstall } from "../../src/usecase/uninstall.js";
import { writeState } from "../../src/state/store.js";

test("purgeInstallDir removes installer-generated files and preserves sibling storage", async () => {
  const root = mkdtempSync(join(tmpdir(), "arrstack-purge-"));
  const installDir = join(root, "arrstack");
  const storageRoot = join(root, "data");
  mkdirSync(installDir, { recursive: true });
  mkdirSync(storageRoot, { recursive: true });

  writeFileSync(join(installDir, "state.json"), "{}");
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

test("purgeInstallDir is idempotent when files are already absent", async () => {
  const installDir = mkdtempSync(join(tmpdir(), "arrstack-purge-empty-"));
  await expect(purgeInstallDir(installDir)).resolves.toBeDefined();
  await expect(purgeInstallDir(installDir)).resolves.toBeDefined();
  expect(existsSync(installDir)).toBe(true);
});

test("runUninstall cleans Bazarr+ managed OCI resources before purging config/ and preserves oci_owner_id if cleanup fails", async () => {
  const ownerId = "aabbccdd11223344";
  const ctrId = "1111111111111111111111111111111111111111111111111111111111111111";

  // Case 1: OCI cleanup succeeds -> managed container removed BEFORE config/ (and oci_owner_id) is deleted.
  const okDir = mkdtempSync(join(tmpdir(), "arrstack-uninst-ok-"));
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
      if (argv[1] === "ps") return { ok: true, code: 0, stdout: `${ctrId}\n`, stderr: "" };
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
        removed.push(argv[3]);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  expect(removed).toEqual([ctrId]);
  expect(existsSync(join(okDir, "config"))).toBe(false);

  // Case 2: OCI cleanup fails (daemon error) -> oci_owner_id is preserved across purge for recovery.
  const failDir = mkdtempSync(join(tmpdir(), "arrstack-uninst-fail-"));
  const failHub = join(failDir, "config", "bazarr", "provider_hub");
  mkdirSync(failHub, { recursive: true });
  writeFileSync(join(failHub, "oci_owner_id"), `${ownerId}\n`);
  writeFileSync(join(failDir, "config", "bazarr", "other.txt"), "delete me");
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

  await runUninstall(failDir, true, {
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv[1] === "ps") return { ok: false, code: 1, stdout: "", stderr: "daemon offline" };
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  expect(existsSync(join(failDir, "config", "bazarr", "other.txt"))).toBe(false);
  expect(readFileSync(join(failHub, "oci_owner_id"), "utf-8").trim()).toBe(ownerId);
});

test("resetInstallDirForFresh (--fresh) removes managed OCI containers & cache volumes before purge, and preserves an unreadable oci_owner_id IN PLACE", async () => {
  const ownerId = "aabbccdd11223344";
  const ctrId = "1111111111111111111111111111111111111111111111111111111111111111";
  const volName = "bazarr-plus-aabbccdd-whisper-cache";

  // Case 1: Clean --fresh removes managed container & cache volume, then purges config/.
  const freshDir = mkdtempSync(join(tmpdir(), "arrstack-fresh-ok-"));
  const freshHub = join(freshDir, "config", "bazarr", "provider_hub");
  mkdirSync(freshHub, { recursive: true });
  writeFileSync(join(freshHub, "oci_owner_id"), `${ownerId}\n`);
  writeFileSync(join(freshDir, "docker-compose.yml"), "services:\n  bazarr:\n    image: x\n");
  writeFileSync(join(freshDir, "state.json"), "{}");

  const removedVols: string[] = [];
  const okRes = await resetInstallDirForFresh(freshDir, {
    log: () => {},
    warn: () => {},
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv[1] === "ps") return { ok: true, code: 0, stdout: `${ctrId}\n`, stderr: "" };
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
            Labels: { "bazarr-plus.managed": "true", "bazarr-plus.owner": ownerId },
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

  // Case 2: Unreadable (mode 000) oci_owner_id inside a writable directory MUST survive purge IN PLACE!
  if (typeof process.getuid === "function" && process.getuid() === 0) return;
  const unreadableDir = mkdtempSync(join(tmpdir(), "arrstack-fresh-unreadable-"));
  const unreadableHub = join(unreadableDir, "config", "bazarr", "provider_hub");
  mkdirSync(unreadableHub, { recursive: true });
  const ownerPath = join(unreadableHub, "oci_owner_id");
  writeFileSync(ownerPath, `${ownerId}\n`);
  writeFileSync(join(unreadableDir, "config", "bazarr", "sibling.txt"), "delete me");
  chmodSync(ownerPath, 0o000);

  const warns: string[] = [];
  try {
    const res = await resetInstallDirForFresh(unreadableDir, {
      log: () => {},
      warn: (m) => warns.push(m),
      execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
    });
    expect(res.ociCleanup.incomplete).toBe(true);
    expect(res.ownerIdPreserved).toBe(true);
    expect(existsSync(ownerPath)).toBe(true);
    expect(existsSync(join(unreadableDir, "config", "bazarr", "sibling.txt"))).toBe(false);
    expect(warns.some((w) => w.includes("Preserved") && w.includes(ownerPath))).toBe(true);
  } finally {
    try { chmodSync(ownerPath, 0o600); } catch { /* ignore */ }
  }
});
