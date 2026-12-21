import { test, expect } from "bun:test";
import { spawnSync } from "bun";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, symlinkSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = join(repoRoot, "src", "cli.ts");

function runCli(...args: string[]) {
  const result = spawnSync(["bun", "run", cliPath, ...args], {
    cwd: repoRoot,
  });
  return {
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  };
}

test("--version prints a version number", () => {
  const { stdout } = runCli("--version");
  expect(stdout.trim()).toMatch(/\d+\.\d+\.\d+/);
});

test("--help includes arrstack", () => {
  const { stdout } = runCli("--help");
  expect(stdout).toContain("arrstack");
});

test("install --yes without --resume fails with a clear error", () => {
  const dir = mkdtempSync(join(tmpdir(), "arrstack-cli-test-"));
  try {
    const { stderr, exitCode } = runCli("install", "--yes", "--install-dir", dir);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("--yes requires --resume");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

test("install --fresh with invalid flag combinations (--yes or --resume) fails BEFORE deleting state or config", () => {
  const dir = mkdtempSync(join(tmpdir(), "arrstack-cli-fresh-"));
  try {
    mkdirSync(join(dir, "config", "bazarr"), { recursive: true });
    writeFileSync(join(dir, "state.json"), '{"keep":true}');
    writeFileSync(join(dir, "config", "bazarr", "keep.txt"), "safe");

    const r1 = runCli("install", "--fresh", "--yes", "--install-dir", dir);
    expect(r1.exitCode).toBe(1);
    expect(r1.stderr).toContain("--yes requires --resume");
    expect(existsSync(join(dir, "state.json"))).toBe(true);
    expect(existsSync(join(dir, "config", "bazarr", "keep.txt"))).toBe(true);

    const r2 = runCli("install", "--fresh", "--resume", "--yes", "--install-dir", dir);
    expect(r2.exitCode).toBe(1);
    expect(r2.stderr).toContain("--fresh and --resume cannot be combined");
    expect(existsSync(join(dir, "state.json"))).toBe(true);
    expect(existsSync(join(dir, "config", "bazarr", "keep.txt"))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

test("CLI rejects empty, whitespace-padded, or forbidden-component --install-dir on --fresh and uninstall --purge BEFORE path.resolve() and deletes nothing in CWD", () => {
  const cwdDir = mkdtempSync(join(tmpdir(), "arrstack-cli-cwd-"));
  try {
    mkdirSync(join(cwdDir, "config", "sonarr"), { recursive: true });
    writeFileSync(join(cwdDir, "state.json"), '{"keep":"cwd"}');
    writeFileSync(join(cwdDir, ".env"), "KEEP=1\n");
    writeFileSync(join(cwdDir, "config", "sonarr", "config.xml"), "<Keep/>");

    const runInCwd = (...args: string[]) => {
      const result = spawnSync(["bun", "run", cliPath, ...args], { cwd: cwdDir });
      return {
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
        exitCode: result.exitCode,
      };
    };

    for (const badDir of [
      "",
      "   ",
      " stack",
      "stack ",
      "bad:dir/../stack",
      "bad$dir/../stack",
      "bad\u2028dir",
      "bad\ufffedir",
    ]) {
      const freshRes = runInCwd("install", "--fresh", "--install-dir", badDir);
      expect(freshRes.exitCode).toBe(1);
      expect(freshRes.stderr).toContain("Install directory path");

      const purgeRes = runInCwd("uninstall", "--purge", "--install-dir", badDir);
      expect(purgeRes.exitCode).toBe(1);
      expect(purgeRes.stderr).toContain("Install directory path");
    }

    // Nothing in CWD was touched or purged!
    expect(existsSync(join(cwdDir, "state.json"))).toBe(true);
    expect(existsSync(join(cwdDir, ".env"))).toBe(true);
    expect(existsSync(join(cwdDir, "config", "sonarr", "config.xml"))).toBe(true);
  } finally {
    rmSync(cwdDir, { recursive: true, force: true });
  }
}, 15_000);

test("CLI rejects invalid --install-dir across doctor, update, show-password, logs, hosts, and hosts --revert", () => {
  const otherCommands: string[][] = [
    ["doctor"],
    ["update"],
    ["show-password"],
    ["logs", "sonarr"],
    ["hosts"],
    ["hosts", "--revert"],
  ];
  for (const cmdArgs of otherCommands) {
    for (const badDir of ["", "bad:dir/../stack", "bad\u2028dir"]) {
      const res = runCli(...cmdArgs, "--install-dir", badDir);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("Install directory path");
    }
  }
}, 15_000);

test("CLI fails cleanly when HOME is unset or relative without --install-dir, while --help still succeeds", () => {
  const cwdDir = mkdtempSync(join(tmpdir(), "arrstack-cli-home-"));
  try {
    const envWithoutHome = { ...process.env };
    delete envWithoutHome.HOME;

    const helpNoHome = spawnSync(["bun", "run", cliPath, "--help"], {
      cwd: cwdDir,
      env: envWithoutHome,
    });
    expect(helpNoHome.exitCode).toBe(0);

    const doctorNoHome = spawnSync(["bun", "run", cliPath, "doctor"], {
      cwd: cwdDir,
      env: envWithoutHome,
    });
    expect(doctorNoHome.exitCode).toBe(1);
    expect(doctorNoHome.stderr.toString()).toContain("HOME environment variable is unset");

    const doctorRelHome = spawnSync(["bun", "run", cliPath, "doctor"], {
      cwd: cwdDir,
      env: { ...envWithoutHome, HOME: "relative-home" },
    });
    expect(doctorRelHome.exitCode).toBe(1);
    expect(doctorRelHome.stderr.toString()).toContain("HOME environment variable is unset or not an absolute path");
  } finally {
    rmSync(cwdDir, { recursive: true, force: true });
  }
});

test("validate-state validates JSON files and stdin ('-') against StateSchema", () => {
  const dir = mkdtempSync(join(tmpdir(), "arrstack-cli-validate-"));
  try {
    const validState = {
      schema_version: 1,
      installer_version: "1.2.3",
      install_dir: "/home/user/arrstack",
      storage_root: "/home/user/arrstack/data",
      extra_paths: [],
      admin: { username: "admin" },
      services_enabled: ["sonarr", "bazarr"],
      gpu: { vendor: "none" },
      remote_access: { mode: "none" },
      local_dns: { enabled: true, tld: "local", install_dnsmasq: true },
      vpn: { enabled: false },
      timezone: "UTC",
      puid: 1000,
      pgid: 1000,
      subtitle_languages: ["en"],
      api_keys: { bazarr: "abc123" },
      secrets: {},
    };
    const validPath = join(dir, "state.json");
    writeFileSync(validPath, JSON.stringify(validState));

    // Valid file passes
    const fileOk = runCli("validate-state", validPath);
    expect(fileOk.exitCode).toBe(0);
    expect(fileOk.stdout.trim()).toBe("OK");

    // Valid stdin ('-') passes
    const stdinOk = spawnSync(["bun", "run", cliPath, "validate-state", "-"], {
      cwd: repoRoot,
      stdin: Buffer.from(JSON.stringify(validState)),
    });
    expect(stdinOk.exitCode).toBe(0);

    // Subtle StateSchema mismatches (non-string service/api_key values, missing fields) fail
    const badElements = spawnSync(["bun", "run", cliPath, "validate-state", "-"], {
      cwd: repoRoot,
      stdin: Buffer.from(
        JSON.stringify({
          ...validState,
          services_enabled: [null],
          api_keys: { bazarr: false },
        }),
      ),
    });
    expect(badElements.exitCode).toBe(1);
    expect(badElements.stderr.toString()).toContain("Invalid state.json");

    // Incomplete state fails
    const incomplete = spawnSync(["bun", "run", cliPath, "validate-state", "-"], {
      cwd: repoRoot,
      stdin: Buffer.from(JSON.stringify({ storage_root: "/mnt/media" })),
    });
    expect(incomplete.exitCode).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

test("validate-state rejects unsafe media paths, malformed JSON, symlinks, directories, and FIFOs", () => {
  const dir = mkdtempSync(join(tmpdir(), "arrstack-cli-validate-edge-"));
  try {
    const validState = {
      schema_version: 1,
      installer_version: "1.2.3",
      install_dir: "/home/user/arrstack",
      storage_root: "/home/user/arrstack/data",
      extra_paths: [],
      admin: { username: "admin" },
      services_enabled: ["sonarr"],
      gpu: { vendor: "none" },
      remote_access: { mode: "none" },
      local_dns: { enabled: true, tld: "local", install_dnsmasq: true },
      vpn: { enabled: false },
      timezone: "UTC",
      puid: 1000,
      pgid: 1000,
      subtitle_languages: ["en"],
      api_keys: {},
      secrets: {},
    };
    const validPath = join(dir, "state.json");
    writeFileSync(validPath, JSON.stringify(validState));

    // Unsafe install_dir / media paths (relative install_dir, '..', tilde, '$', ':', edge whitespace, nested inside config/) fail
    for (const badPatch of [
      { install_dir: "relative/arrstack" },
      { install_dir: "/home/user/../arrstack" },
      { storage_root: "~/arrstack/data" },
      { storage_root: "/srv/link/../arrstack/config/media" },
      { storage_root: "/srv/$MEDIA/data" },
      { storage_root: "/srv/disk:1/data" },
      { storage_root: " /srv/media" },
      { storage_root: "/home/user/arrstack/config/media" },
      { extra_paths: ["/srv/disk:2/movies"] },
    ]) {
      const badPathRes = spawnSync(["bun", "run", cliPath, "validate-state", "-"], {
        cwd: repoRoot,
        stdin: Buffer.from(JSON.stringify({ ...validState, ...badPatch })),
      });
      expect(badPathRes.exitCode).toBe(1);
      expect(badPathRes.stderr.toString()).toContain("Invalid state.json");
    }

    // Symlink target is rejected (O_NOFOLLOW)
    const linkPath = join(dir, "link-state.json");
    symlinkSync(validPath, linkPath);
    const linkRes = runCli("validate-state", linkPath);
    expect(linkRes.exitCode).toBe(1);
    expect(linkRes.stderr).toContain("Invalid state.json");

    // Malformed JSON and directories fail cleanly
    const badJson = spawnSync(["bun", "run", cliPath, "validate-state", "-"], {
      cwd: repoRoot,
      stdin: Buffer.from("{not-json"),
    });
    expect(badJson.exitCode).toBe(1);
    expect(badJson.stderr.toString()).toContain("Invalid state.json");

    const dirRes = runCli("validate-state", dir);
    expect(dirRes.exitCode).toBe(1);
    expect(dirRes.stderr).toContain("not a regular file");

    // FIFO (named pipe) without a writer must fail cleanly without hanging (O_NONBLOCK)
    const fifoPath = join(dir, "state.fifo");
    const mkfifoRes = spawnSync(["mkfifo", fifoPath]);
    if (mkfifoRes.exitCode === 0) {
      const fifoRes = spawnSync(["bun", "run", cliPath, "validate-state", fifoPath], {
        cwd: repoRoot,
        timeout: 3000,
      });
      expect(fifoRes.exitCode).toBe(1);
      expect(fifoRes.stderr.toString()).toContain("not a regular file");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

test("install --fresh aborts on non-Caddy partial purge and --non-interactive rejects wizard invocations without deleting files", () => {
  const dir = mkdtempSync(join(tmpdir(), "arrstack-cli-partial-"));
  const fakeBin = join(dir, "fake-bin");
  const stackDir = join(dir, "stack");
  const lockedSubdir = join(stackDir, "config", "locked");
  try {
    mkdirSync(fakeBin, { recursive: true });
    // Deterministic stub docker returning empty container inventory (exit 0), so
    // the test never depends on host Docker daemon access.
    const dockerStub = join(fakeBin, "docker");
    writeFileSync(dockerStub, "#!/bin/sh\nexit 0\n");
    chmodSync(dockerStub, 0o755);

    mkdirSync(lockedSubdir, { recursive: true });
    writeFileSync(join(lockedSubdir, "db.sqlite"), "keep");

    const envWithStub = { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` };

    // --non-interactive must fail closed on bare default command, install without --resume,
    // and install --fresh BEFORE performing any destructive teardown.
    const nonIntDefault = spawnSync(["bun", "run", cliPath, "--non-interactive"], {
      cwd: repoRoot,
      env: envWithStub,
    });
    expect(nonIntDefault.exitCode).toBe(1);
    expect(nonIntDefault.stderr.toString()).toContain("--non-interactive");

    const nonIntFresh = spawnSync(
      ["bun", "run", cliPath, "--non-interactive", "install", "--fresh", "--install-dir", stackDir],
      { cwd: repoRoot, env: envWithStub },
    );
    expect(nonIntFresh.exitCode).toBe(1);
    expect(nonIntFresh.stderr.toString()).toContain("--fresh requires the interactive wizard");
    expect(existsSync(join(lockedSubdir, "db.sqlite"))).toBe(true);

    const nonIntInstall = spawnSync(
      ["bun", "run", cliPath, "--non-interactive", "install", "--install-dir", stackDir],
      { cwd: repoRoot, env: envWithStub },
    );
    expect(nonIntInstall.exitCode).toBe(1);
    expect(nonIntInstall.stderr.toString()).toContain("--non-interactive install requires --resume");

    // --non-interactive install --resume routes directly into runResume (never Ink)
    const emptyDir = join(dir, "empty-resume");
    mkdirSync(emptyDir, { recursive: true });
    const nonIntResume = spawnSync(
      ["bun", "run", cliPath, "--non-interactive", "install", "--resume", "--install-dir", emptyDir],
      { cwd: repoRoot, env: envWithStub },
    );
    expect(nonIntResume.exitCode).toBe(1);
    expect(nonIntResume.stderr.toString()).toContain("No state.json found");

    // Permission-based partial purge check requires an unprivileged user (root bypasses chmod 0500).
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      chmodSync(lockedSubdir, 0o500);
      const res = spawnSync(
        ["bun", "run", cliPath, "install", "--fresh", "--install-dir", stackDir],
        { cwd: repoRoot, env: envWithStub },
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr.toString()).toContain("Fresh install aborted after partial purge");
      expect(res.stderr.toString()).toContain("arrstack install");
    }
  } finally {
    try {
      chmodSync(lockedSubdir, 0o700);
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--help lists all subcommands", () => {
  const { stdout } = runCli("--help");
  expect(stdout).toContain("install");
  expect(stdout).toContain("doctor");
  expect(stdout).toContain("update");
  expect(stdout).toContain("show-password");
  expect(stdout).toContain("uninstall");
  expect(stdout).toContain("logs");
  expect(stdout).toContain("validate-state");
});
