import { describe, test, expect, afterEach } from "bun:test";
import { spawnSync as childSpawnSync } from "node:child_process";
import { createServer } from "node:net";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  atomicWriteFileExclusive,
  chmodRegularFileNoFollow,
  chownDirNoFollow,
  ensureDirNoFollow,
  readRegularFileBufferNoFollow,
  readRegularFileNoFollow,
  UnsafePathError,
} from "../../src/lib/fs.js";

const dirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("atomicWriteFileExclusive", () => {
  test("writes full UTF-8 content across chunked short writes with mode 0600", () => {
    const dir = makeDir("arrstack-fs-ok-");
    const target = join(dir, "state.json");
    const payload = "x".repeat(5000);
    let calls = 0;

    atomicWriteFileExclusive(target, payload, {
      mode: 0o600,
      writeBufferFn: (fd, buf, offset, length) => {
        calls += 1;
        // Simulate partial/short writes (at most 1024 bytes per write call).
        const { writeSync } = require("node:fs");
        return writeSync(fd, buf, offset, Math.min(length, 1024));
      },
    });

    expect(calls).toBe(5);
    expect(readFileSync(target, "utf-8")).toBe(payload);
    expect(statSync(target).mode & 0o777).toBe(0o600);
  });

  test("rejects zero-progress short write and failing write, leaving destination intact and removing temp file", () => {
    const dir = makeDir("arrstack-fs-fail-");
    const target = join(dir, "config.yaml");
    writeFileSync(target, "original-valid-config", { mode: 0o600 });

    // Case 1: Zero-progress write (0 bytes written) must throw, keep original, and delete temp file.
    expect(() =>
      atomicWriteFileExclusive(target, "replacement-content", {
        writeBufferFn: () => 0,
      }),
    ).toThrow(/short write/);
    expect(readFileSync(target, "utf-8")).toBe("original-valid-config");
    expect(readdirSync(dir)).toEqual(["config.yaml"]);

    // Case 2: Mid-write ENOSPC/EFBIG error after partial bytes must throw, keep original, and delete temp file.
    let partialCalls = 0;
    expect(() =>
      atomicWriteFileExclusive(target, "x".repeat(4096), {
        writeBufferFn: (fd, buf, offset, length) => {
          partialCalls += 1;
          if (partialCalls === 1) {
            const { writeSync } = require("node:fs");
            return writeSync(fd, buf, offset, Math.min(length, 1024));
          }
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        },
      }),
    ).toThrow(/ENOSPC/);
    expect(readFileSync(target, "utf-8")).toBe("original-valid-config");
    expect(readdirSync(dir)).toEqual(["config.yaml"]);
  });

  test("enforces O_EXCL (throws EEXIST) if a symlink or file already occupies the exact temp path", () => {
    const dir = makeDir("arrstack-fs-excl-");
    const target = join(dir, "state.json");
    const external = join(dir, "external-secret.txt");
    const collidingTmp = join(dir, ".state.json.collide.tmp");
    writeFileSync(target, "original-state");
    writeFileSync(external, "untouched-external");
    symlinkSync(external, collidingTmp);

    expect(() =>
      atomicWriteFileExclusive(target, "new-state", {
        tmpPathFactory: () => collidingTmp,
      }),
    ).toThrow(/EEXIST/);
    // Neither the symlink target nor the original destination was modified, and the colliding link stays untouched.
    expect(readFileSync(external, "utf-8")).toBe("untouched-external");
    expect(readFileSync(target, "utf-8")).toBe("original-state");
    expect(existsSync(collidingTmp)).toBe(true);
  });

  test("propagates real fsyncSync failures (EIO) leaving destination intact and unlinking temp file, while tolerating EINVAL", () => {
    const dir = makeDir("arrstack-fs-fsync-");
    const target = join(dir, "state.json");
    writeFileSync(target, "good-state", { mode: 0o600 });

    let synced = false;
    expect(() =>
      atomicWriteFileExclusive(target, "new-state", {
        fsyncFn: () => {
          synced = true;
          throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        },
      }),
    ).toThrow(/EIO/);
    expect(synced).toBe(true);
    expect(readFileSync(target, "utf-8")).toBe("good-state");
    expect(readdirSync(dir)).toEqual(["state.json"]);

    // EINVAL (filesystem does not support fsync) is tolerated cleanly.
    atomicWriteFileExclusive(target, "updated-state", {
      fsyncFn: () => {
        throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
      },
    });
    expect(readFileSync(target, "utf-8")).toBe("updated-state");
  });
});

describe("chmodRegularFileNoFollow, readRegularFileNoFollow, and chownDirNoFollow", () => {
  test("tightens permissions & reads real regular files while refusing symlinks in final file or ancestor directories", () => {
    const root = makeDir("arrstack-chmod-");
    const installDir = join(root, "stack");
    const externalDir = join(root, "external");
    mkdirSync(join(installDir, "config", "bazarr", "config"), { recursive: true });
    mkdirSync(externalDir, { recursive: true });

    // Real regular file under real ancestors -> tightened to 0600.
    const realCfg = join(installDir, "config", "bazarr", "config", "config.yaml");
    writeFileSync(realCfg, "auth:\n  apikey: abc\n", { mode: 0o644 });
    chmodSync(realCfg, 0o644);
    expect(chmodRegularFileNoFollow(installDir, realCfg, 0o600)).toBe(true);
    expect(statSync(realCfg).mode & 0o777).toBe(0o600);

    // Final file is a symlink -> refused, external file keeps 0644!
    const extFile = join(externalDir, "secret.yaml");
    writeFileSync(extFile, "keep", { mode: 0o644 });
    chmodSync(extFile, 0o644);
    const symCfg = join(installDir, "config", "bazarr", "config", "sym.yaml");
    symlinkSync(extFile, symCfg);
    expect(chmodRegularFileNoFollow(installDir, symCfg, 0o600)).toBe(false);
    expect(statSync(extFile).mode & 0o777).toBe(0o644);

    // Ancestor directory is a symlink -> refused, external file keeps 0644!
    const symStack = join(root, "sym-stack");
    mkdirSync(join(symStack, "config"), { recursive: true });
    symlinkSync(externalDir, join(symStack, "config", "bazarr"));
    expect(chmodRegularFileNoFollow(symStack, join(symStack, "config", "bazarr", "secret.yaml"), 0o600)).toBe(false);
    expect(statSync(extFile).mode & 0o777).toBe(0o644);

    // readRegularFileNoFollow reads real file, returns null on ENOENT, throws on symlinks.
    expect(readRegularFileNoFollow(installDir, realCfg)).toContain("apikey: abc");
    expect(readRegularFileNoFollow(installDir, join(installDir, "config", "bazarr", "config", "missing.yaml"))).toBeNull();
    expect(() => readRegularFileNoFollow(installDir, symCfg)).toThrow(/symlink/);
    expect(() => readRegularFileNoFollow(symStack, join(symStack, "config", "bazarr", "secret.yaml"))).toThrow(/symlink/);

    // chownDirNoFollow succeeds on a real directory (using own uid/gid) and rejects symlinks.
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    const gid = typeof process.getgid === "function" ? process.getgid() : 1000;
    const realDir = join(installDir, "config", "bazarr", "config");
    ensureDirNoFollow(installDir, realDir);
    expect(() => chownDirNoFollow(installDir, realDir, uid, gid)).not.toThrow();
    expect(() => chownDirNoFollow(symStack, join(symStack, "config", "bazarr"), uid, gid)).toThrow(
      UnsafePathError,
    );

    // atomicWriteFileExclusive with rootDir pins directory FD and refuses replacing a symlinked target.
    atomicWriteFileExclusive(realCfg, "auth:\n  apikey: pinned\n", { mode: 0o600, rootDir: installDir });
    expect(readRegularFileNoFollow(installDir, realCfg)).toContain("apikey: pinned");
    expect(() =>
      atomicWriteFileExclusive(symCfg, "overwrite", { mode: 0o600, rootDir: installDir }),
    ).toThrow(UnsafePathError);
    expect(readFileSync(extFile, "utf-8")).toBe("keep");
  });

  test("never blocks on a FIFO (named pipe) without a writer (enforced by external child-process timeout)", () => {
    const dir = makeDir("arrstack-fifo-");
    const cfgDir = join(dir, "config", "bazarr", "config");
    mkdirSync(cfgDir, { recursive: true });
    const fifoPath = join(cfgDir, "config.yaml");
    const mk = childSpawnSync("mkfifo", [fifoPath], { encoding: "utf-8" });
    expect(mk.status).toBe(0);

    const fsModPath = resolve(import.meta.dir, "../../src/lib/fs.ts");
    const script = `
      const { readRegularFileNoFollow, readRegularFileBufferNoFollow, chmodRegularFileNoFollow, UnsafePathError } = await import(${JSON.stringify(fsModPath)});
      const dir = ${JSON.stringify(dir)};
      const fifoPath = ${JSON.stringify(fifoPath)};
      let r1 = false;
      try { readRegularFileNoFollow(dir, fifoPath); } catch (e) { r1 = e instanceof UnsafePathError; }
      let r2 = false;
      try { readRegularFileBufferNoFollow(dir, fifoPath); } catch (e) { r2 = e instanceof UnsafePathError; }
      const r3 = chmodRegularFileNoFollow(dir, fifoPath, 0o600) === false;
      console.log(JSON.stringify({ r1, r2, r3 }));
      process.exit(r1 && r2 && r3 ? 0 : 1);
    `;
    const child = childSpawnSync(process.execPath, ["-e", script], {
      timeout: 2000,
      encoding: "utf-8",
    });
    expect(child.error).toBeUndefined();
    expect(child.signal).toBeNull();
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toEqual({ r1: true, r2: true, r3: true });
  });

  test("rejects Unix-domain sockets as UnsafePathError for read, chmod, and pinned atomic write", async () => {
    const dir = makeDir("arrstack-sock-");
    const cfgDir = join(dir, "config", "bazarr", "config");
    mkdirSync(cfgDir, { recursive: true });
    const sockPath = join(cfgDir, "config.yaml");
    const server = createServer();
    await new Promise<void>((res, rej) => {
      server.once("error", rej);
      server.listen(sockPath, () => res());
    });
    try {
      expect(() => readRegularFileNoFollow(dir, sockPath)).toThrow(UnsafePathError);
      expect(() => readRegularFileBufferNoFollow(dir, sockPath)).toThrow(UnsafePathError);
      expect(chmodRegularFileNoFollow(dir, sockPath, 0o600)).toBe(false);
      expect(() =>
        atomicWriteFileExclusive(sockPath, "auth:\n  apikey: bad\n", { mode: 0o600, rootDir: dir }),
      ).toThrow(UnsafePathError);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }
  });
});
