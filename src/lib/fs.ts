import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

export interface AtomicWriteOptions {
  mode?: number;
  uid?: number;
  gid?: number;
  /** Injectable temp path generator for unit tests (e.g. O_EXCL collision tests). */
  tmpPathFactory?: () => string;
  /** Injectable write implementation for unit tests (e.g. short-write failure tests). */
  writeBufferFn?: (fd: number, buf: Buffer, offset: number, length: number) => number;
}

/**
 * Atomically write UTF-8 `content` to `targetPath` via an exclusive (`O_EXCL`),
 * randomized sibling temp file with restrictive permissions, looping until
 * every byte is written, `fsyncSync`ing before close, and unlinking the temp
 * file on any failure so partial/short writes or symlinks can never corrupt or
 * redirect the destination.
 */
export function atomicWriteFileExclusive(
  targetPath: string,
  content: string,
  opts: AtomicWriteOptions = {},
): void {
  const mode = opts.mode ?? 0o600;
  const dir = dirname(targetPath);
  const name = basename(targetPath);
  const tmpPath = opts.tmpPathFactory
    ? opts.tmpPathFactory()
    : join(dir, `.${name}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const writeChunk = opts.writeBufferFn ?? ((fd, buf, offset, len) => writeSync(fd, buf, offset, len));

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
    try { fsyncSync(fd); } catch { /* ignore on filesystems without fsync */ }
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (created) {
      try { unlinkSync(tmpPath); } catch { /* ignore cleanup failure */ }
    }
    throw err;
  }
}

/**
 * Tighten permissions on a regular file under `rootDir` without ever following
 * symlinks in either its ancestor directories (relative to `rootDir`) or the
 * final path component (opened with `O_NOFOLLOW` and verified with `fstatSync`).
 * Returns `true` if `fchmodSync` ran, `false` if absent or rejected as unsafe.
 */
export function chmodRegularFileNoFollow(
  rootDir: string,
  filePath: string,
  mode: number,
): boolean {
  const absRoot = resolve(rootDir);
  const absFile = resolve(filePath);
  const rel = relative(absRoot, absFile);
  if (!rel || rel.startsWith("..") || rel.startsWith(sep)) {
    return false;
  }
  const parts = rel.split(sep).filter(Boolean);
  let cur = absRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch {
      return false;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return false;
    }
  }
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
  let fd: number | null = null;
  try {
    fd = openSync(absFile, fsConstants.O_RDONLY | noFollowFlag);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return false;
    }
    fchmodSync(fd, mode);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}
