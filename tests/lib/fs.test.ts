import { describe, test, expect, afterEach } from "bun:test";
import { spawnSync as childSpawnSync } from "node:child_process";
import { createServer } from "node:net";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  atomicWriteFileExclusive,
  chmodRegularFileNoFollow,
  chownDirNoFollow,
  ensureDirNoFollow,
  openRegularFileWriteNoFollow,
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

    // Atomic write syncs BOTH the temp file FD and the containing directory FD
    // after rename (with or without rootDir), and propagates parent-dir EIO.
    const syncedFds: number[] = [];
    atomicWriteFileExclusive(target, "dir-synced-state", {
      rootDir: dir,
      fsyncFn: (fd) => {
        syncedFds.push(fd);
      },
    });
    expect(syncedFds.length).toBe(2);
    expect(syncedFds[0]).not.toBe(syncedFds[1]);
    expect(readFileSync(target, "utf-8")).toBe("dir-synced-state");

    let callCount = 0;
    expect(() =>
      atomicWriteFileExclusive(target, "dir-eio-state", {
        rootDir: dir,
        fsyncFn: () => {
          callCount += 1;
          if (callCount === 2) {
            throw Object.assign(new Error("EIO: parent dir sync failed"), { code: "EIO" });
          }
        },
      }),
    ).toThrow(/parent dir sync failed/);
    expect(callCount).toBe(2);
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

  test("openRegularFileWriteNoFollow supports regular append/truncate and rejects symlinks, hard links, directories, and FIFOs", () => {
    const dir = makeDir("arrstack-open-write-");
    const external = makeDir("arrstack-open-write-ext-");

    // 1. Regular file create, append, and truncate
    const logPath = join(dir, "app.log");
    const fd1 = openRegularFileWriteNoFollow(dir, logPath, { truncate: false, mode: 0o600 });
    writeSync(fd1, "line1\n");
    closeSync(fd1);
    const fd2 = openRegularFileWriteNoFollow(dir, logPath, { truncate: false, mode: 0o600 });
    writeSync(fd2, "line2\n");
    closeSync(fd2);
    expect(readFileSync(logPath, "utf-8")).toBe("line1\nline2\n");
    expect(statSync(logPath).mode & 0o777).toBe(0o600);

    const fd3 = openRegularFileWriteNoFollow(dir, logPath, { truncate: true, mode: 0o644 });
    writeSync(fd3, "fresh\n");
    closeSync(fd3);
    expect(readFileSync(logPath, "utf-8")).toBe("fresh\n");
    expect(statSync(logPath).mode & 0o777).toBe(0o644);

    // 2. Hard-linked regular file is refused BEFORE truncation or chmod with an actionable hint
    const origTarget = join(external, "target.txt");
    writeFileSync(origTarget, "ORIGINAL-DATA", { mode: 0o644 });
    chmodSync(origTarget, 0o644);
    const hardLinkPath = join(dir, "hardlinked.log");
    linkSync(origTarget, hardLinkPath);
    let hardLinkErr: unknown;
    try {
      openRegularFileWriteNoFollow(dir, hardLinkPath, { truncate: true, mode: 0o600 });
    } catch (e) {
      hardLinkErr = e;
    }
    expect(hardLinkErr).toBeInstanceOf(UnsafePathError);
    expect((hardLinkErr as Error).message).toContain("mv ");
    expect(readFileSync(origTarget, "utf-8")).toBe("ORIGINAL-DATA");
    expect(statSync(origTarget).mode & 0o777).toBe(0o644);

    // 3. Symlink and directory are refused as UnsafePathError
    const symPath = join(dir, "sym.log");
    symlinkSync(origTarget, symPath);
    expect(() =>
      openRegularFileWriteNoFollow(dir, symPath, { truncate: true, mode: 0o600 }),
    ).toThrow(UnsafePathError);
    expect(readFileSync(origTarget, "utf-8")).toBe("ORIGINAL-DATA");

    const subDir = join(dir, "dir.log");
    mkdirSync(subDir);
    expect(() =>
      openRegularFileWriteNoFollow(dir, subDir, { truncate: false, mode: 0o600 }),
    ).toThrow(UnsafePathError);

    // 4. FIFO without reader and FIFO with open reader both fail non-blocking with UnsafePathError
    const fifoPath = join(dir, "pipe.log");
    const mk = childSpawnSync("mkfifo", [fifoPath]);
    if (mk.status === 0) {
      expect(() =>
        openRegularFileWriteNoFollow(dir, fifoPath, { truncate: true, mode: 0o600 }),
      ).toThrow(UnsafePathError);
      const readerFd = openSync(fifoPath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
      try {
        expect(() =>
          openRegularFileWriteNoFollow(dir, fifoPath, { truncate: true, mode: 0o600 }),
        ).toThrow(UnsafePathError);
      } finally {
        closeSync(readerFd);
      }
    }

    // 5. Read-only regular file and read-only parent dir produce distinct hints and preserve code + cause
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const roPath = join(dir, "readonly.log");
      writeFileSync(roPath, "keep\n");
      chmodSync(roPath, 0o400);
      try {
        let roErr: any;
        try {
          openRegularFileWriteNoFollow(dir, roPath, { truncate: false, mode: 0o644 });
        } catch (e) {
          roErr = e;
        }
        expect(roErr).toBeInstanceOf(Error);
        expect(roErr.message).toContain("Cannot open");
        expect(roErr.message).toContain("sudo chown");
        expect(roErr.code).toBe("EACCES");
        expect(roErr.cause).toBeDefined();
      } finally {
        chmodSync(roPath, 0o644);
      }

      const roDir = join(dir, "ro-parent");
      mkdirSync(roDir);
      chmodSync(roDir, 0o500);
      try {
        let dirErr: any;
        try {
          openRegularFileWriteNoFollow(dir, join(roDir, "new.log"), { truncate: true, mode: 0o600 });
        } catch (e) {
          dirErr = e;
        }
        expect(dirErr).toBeInstanceOf(Error);
        expect(dirErr.message).toContain("Cannot create");
        expect(dirErr.message).toContain(roDir);
        expect(dirErr.code).toBe("EACCES");
        expect(dirErr.cause).toBeDefined();
      } finally {
        chmodSync(roDir, 0o700);
      }

      const unsearchableDir = join(dir, "no-exec-parent");
      mkdirSync(unsearchableDir);
      chmodSync(unsearchableDir, 0o600);
      try {
        let searchErr: any;
        try {
          openRegularFileWriteNoFollow(dir, join(unsearchableDir, "blocked.log"), {
            truncate: true,
            mode: 0o600,
          });
        } catch (e) {
          searchErr = e;
        }
        expect(searchErr).toBeInstanceOf(Error);
        expect(searchErr.message).toContain("Cannot open or create");
        expect(searchErr.message).toContain(unsearchableDir);
        expect(searchErr.message).toContain("blocked.log");
        expect(searchErr.code).toBe("EACCES");
        expect(searchErr.cause).toBeDefined();
      } finally {
        chmodSync(unsearchableDir, 0o700);
      }

      // 6. When running as root (process.getuid() === 0), fchownSync EPERM failures
      // propagate in BOTH openRegularFileWriteNoFollow and atomicWriteFileExclusive.
      const origGetuid = process.getuid;
      process.getuid = () => 0;
      try {
        let openChownErr: any;
        try {
          const leakedFd = openRegularFileWriteNoFollow(dir, join(dir, "root-open-chown.log"), {
            truncate: true,
            mode: 0o600,
            uid: 1,
            gid: 1,
          });
          closeSync(leakedFd);
        } catch (e) {
          openChownErr = e;
        }
        expect(openChownErr).toBeInstanceOf(Error);
        expect(openChownErr.code).toBe("EPERM");

        let atomicChownErr: any;
        try {
          atomicWriteFileExclusive(join(dir, "root-atomic-chown.txt"), "hello", {
            mode: 0o600,
            uid: 1,
            gid: 1,
            rootDir: dir,
          });
        } catch (e) {
          atomicChownErr = e;
        }
        expect(atomicChownErr).toBeInstanceOf(Error);
        expect(atomicChownErr.code).toBe("EPERM");
      } finally {
        process.getuid = origGetuid;
      }
    }
  });
});
