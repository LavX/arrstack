import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const FSYNC_UNSUPPORTED_CODES = new Set(["EINVAL", "ENOTSUP", "EROFS"]);

export interface AtomicWriteOptions {
  mode?: number;
  uid?: number;
  gid?: number;
  /** When set, rejects any symlink in ancestors under `rootDir` or on `targetPath` before writing. */
  rootDir?: string;
  /** Injectable temp path generator for unit tests (e.g. O_EXCL collision tests). */
  tmpPathFactory?: () => string;
  /** Injectable write implementation for unit tests (e.g. short-write failure tests). */
  writeBufferFn?: (fd: number, buf: Buffer, offset: number, length: number) => number;
  /** Injectable fsync implementation for unit tests (e.g. EIO/ENOSPC fsync failure tests). */
  fsyncFn?: (fd: number) => void;
}

/**
 * Verify every existing path component from `rootDir` down to `targetPath` using
 * `lstatSync` (never following symlinks). Rejects any symlink or non-directory
 * ancestor, and when `targetPath` exists, enforces `expectDir` (directory vs
 * regular file). Throws an Error on unsafe paths or containment escapes.
 */
export function assertSafeSubpathNoSymlinks(
  rootDir: string,
  targetPath: string,
  opts: { allowMissing?: boolean; expectDir?: boolean } = {},
): void {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  const rel = relative(absRoot, absTarget);
  if (!rel || rel.startsWith("..") || rel.startsWith(sep)) {
    throw new Error(`refusing unsafe path outside ${absRoot}: ${targetPath}`);
  }
  const parts = rel.split(sep).filter(Boolean);
  let cur = absRoot;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    const isFinal = i === parts.length - 1;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err: any) {
      if (err && err.code === "ENOENT") {
        if (opts.allowMissing) return;
        throw err;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to traverse symlink at ${cur}`);
    }
    if (!isFinal) {
      if (!st.isDirectory()) {
        throw new Error(`refusing non-directory ancestor at ${cur}`);
      }
    } else if (opts.expectDir) {
      if (!st.isDirectory()) {
        throw new Error(`expected directory at ${cur}`);
      }
    } else if (!st.isFile()) {
      throw new Error(`expected regular file at ${cur}`);
    }
  }
}

/**
 * Atomically write UTF-8 `content` to `targetPath` via an exclusive (`O_EXCL`),
 * randomized sibling temp file with restrictive permissions, looping until
 * every byte is written, propagating real `fsyncSync` failures (EIO/ENOSPC/EDQUOT),
 * and unlinking the temp file on any failure so partial writes or symlinks can
 * never corrupt or redirect the destination.
 */
export function atomicWriteFileExclusive(
  targetPath: string,
  content: string,
  opts: AtomicWriteOptions = {},
): void {
  if (opts.rootDir) {
    assertSafeSubpathNoSymlinks(opts.rootDir, targetPath, {
      allowMissing: true,
      expectDir: false,
    });
  }
  const mode = opts.mode ?? 0o600;
  const dir = dirname(targetPath);
  const name = basename(targetPath);
  const tmpPath = opts.tmpPathFactory
    ? opts.tmpPathFactory()
    : join(dir, `.${name}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const writeChunk =
    opts.writeBufferFn ?? ((fd, buf, offset, len) => writeSync(fd, buf, offset, len));
  const syncFd = opts.fsyncFn ?? fsyncSync;

  const buf = Buffer.from(content, "utf-8");
  let fd: number | null = null;
  let created = false;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      mode,
    );
    created = true;
    let offset = 0;
    while (offset < buf.length) {
      const written = writeChunk(fd, buf, offset, buf.length - offset);
      if (!Number.isFinite(written) || written <= 0) {
        throw new Error(`short write to ${tmpPath}: wrote ${offset} of ${buf.length} bytes`);
      }
      offset += written;
    }
    try { fchmodSync(fd, mode); } catch { /* ignore */ }
    if (opts.uid !== undefined && opts.gid !== undefined) {
      try { fchownSync(fd, opts.uid, opts.gid); } catch { /* non-root */ }
    }
    try {
      syncFd(fd);
    } catch (syncErr: any) {
      if (!syncErr || !FSYNC_UNSUPPORTED_CODES.has(String(syncErr.code ?? ""))) {
        throw syncErr;
      }
    }
    const toClose = fd;
    fd = null;
    closeSync(toClose);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      const toClose = fd;
      fd = null;
      try { closeSync(toClose); } catch { /* ignore */ }
    }
    if (created) {
      try { unlinkSync(tmpPath); } catch { /* ignore cleanup failure */ }
    }
    throw err;
  }
}

function openRegularFileNoFollow(rootDir: string, filePath: string): number | null {
  assertSafeSubpathNoSymlinks(rootDir, filePath, { allowMissing: true, expectDir: false });
  const absFile = resolve(filePath);
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0) |
    (fsConstants.O_NOCTTY ?? 0);
  let fd: number;
  try {
    fd = openSync(absFile, flags);
  } catch (err: any) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
  const st = fstatSync(fd);
  if (!st.isFile()) {
    closeSync(fd);
    throw new Error(`refusing non-regular file at ${absFile}`);
  }
  return fd;
}

/**
 * Read a UTF-8 regular file under `rootDir` without following symlinks in any
 * ancestor or the final component and without blocking on a FIFO (`O_NONBLOCK`).
 * Returns `null` if the file (or an ancestor) does not exist (`ENOENT`).
 * Throws on symlinks, non-regular files (e.g. FIFO/directory), or read errors.
 */
export function readRegularFileNoFollow(rootDir: string, filePath: string): string | null {
  let fd: number | null = null;
  try {
    fd = openRegularFileNoFollow(rootDir, filePath);
    if (fd === null) return null;
    return readFileSync(fd, "utf-8");
  } finally {
    if (fd !== null) {
      const toClose = fd;
      fd = null;
      try { closeSync(toClose); } catch { /* ignore */ }
    }
  }
}

/**
 * Tighten permissions on a regular file under `rootDir` without ever following
 * symlinks in either its ancestor directories or the final path component, and
 * without blocking on a FIFO (`O_NOFOLLOW | O_NONBLOCK | O_NOCTTY`).
 * Returns `true` if `fchmodSync` ran, `false` if absent or rejected as unsafe.
 */
export function chmodRegularFileNoFollow(
  rootDir: string,
  filePath: string,
  mode: number,
): boolean {
  let fd: number | null = null;
  try {
    fd = openRegularFileNoFollow(rootDir, filePath);
    if (fd === null) return false;
    fchmodSync(fd, mode);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      const toClose = fd;
      fd = null;
      try { closeSync(toClose); } catch { /* ignore */ }
    }
  }
}

/**
 * Change ownership of a real directory under `rootDir` via descriptor-based
 * `fchownSync` (`O_RDONLY | O_NOFOLLOW | O_DIRECTORY`), refusing to follow
 * symlinks in any ancestor or the final directory. Ignores non-root EPERM.
 */
export function chownDirNoFollow(
  rootDir: string,
  dirPath: string,
  uid: number,
  gid: number,
): void {
  assertSafeSubpathNoSymlinks(rootDir, dirPath, { allowMissing: false, expectDir: true });
  const absDir = resolve(dirPath);
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_DIRECTORY ?? 0);
  let fd: number | null = null;
  try {
    fd = openSync(absDir, flags);
    const st = fstatSync(fd);
    if (!st.isDirectory()) {
      throw new Error(`expected directory at ${absDir}`);
    }
    try { fchownSync(fd, uid, gid); } catch { /* non-root */ }
  } finally {
    if (fd !== null) {
      const toClose = fd;
      fd = null;
      try { closeSync(toClose); } catch { /* ignore */ }
    }
  }
}
