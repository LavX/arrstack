import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { shellQuote } from "./shell.js";

const FSYNC_UNSUPPORTED_CODES = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EROFS"]);

/**
 * Thrown when a path under an installation directory traverses a symlink,
 * non-directory ancestor, or unexpected non-regular file (such as a FIFO or
 * symlinked target). Distinct from ordinary EACCES/ENOENT errors so callers
 * can abort unsafe deployments while keeping permission-denied fallbacks.
 */
export class UnsafePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafePathError";
  }
}

export interface AtomicWriteOptions {
  mode?: number;
  uid?: number;
  gid?: number;
  /**
   * When set, anchors parent directory traversal, exclusive temp creation,
   * rename, and error cleanup to pinned directory FDs under `rootDir` (via
   * `/proc/self/fd/<dirfd>` + `O_NOFOLLOW`), preventing symlink traversal and
   * concurrent ancestor replacement.
   */
  rootDir?: string;
  /** Injectable temp path generator for unit tests (e.g. O_EXCL collision tests). */
  tmpPathFactory?: () => string;
  /** Injectable write implementation for unit tests (e.g. short-write failure tests). */
  writeBufferFn?: (fd: number, buf: Buffer, offset: number, length: number) => number;
  /** Injectable fsync implementation for unit tests (e.g. EIO/ENOSPC fsync failure tests). */
  fsyncFn?: (fd: number) => void;
}

function safeClose(fd: number | null): void {
  if (fd === null) return;
  try {
    closeSync(fd);
  } catch {
    /* ignore */
  }
}

function splitRelativeSegments(rootDir: string, targetPath: string): string[] {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  const rel = relative(absRoot, absTarget);
  if (!rel || rel.startsWith("..") || rel.startsWith(sep)) {
    throw new UnsafePathError(`refusing unsafe path outside ${absRoot}: ${targetPath}`);
  }
  return rel.split(sep).filter(Boolean);
}

function openDirStepNoFollow(parentFd: number, segment: string, displayPath: string): number {
  const dirFlags =
    fsConstants.O_RDONLY |
    (fsConstants.O_DIRECTORY ?? 0) |
    (fsConstants.O_NOFOLLOW ?? 0);
  const stepPath = `/proc/self/fd/${parentFd}/${segment}`;
  try {
    const childFd = openSync(stepPath, dirFlags);
    const st = fstatSync(childFd);
    if (!st.isDirectory()) {
      safeClose(childFd);
      throw new UnsafePathError(
        `refusing non-directory ancestor at ${displayPath}. Service and installer paths under the install root must be real directories (not symlinks); use a bind mount or move the whole stack with --install-dir instead.`,
      );
    }
    return childFd;
  } catch (err: any) {
    if (err instanceof UnsafePathError) throw err;
    if (err && (err.code === "ELOOP" || err.code === "ENOTDIR")) {
      throw new UnsafePathError(
        `refusing to traverse symlink or non-directory at ${displayPath}. Service and installer paths under the install root must be real directories (not symlinks); use a bind mount or move the whole stack with --install-dir instead.`,
      );
    }
    throw err;
  }
}

/**
 * Walk from `rootDir` through `segments` using pinned directory file descriptors
 * (`/proc/self/fd/<dirfd>/<segment>` with `O_DIRECTORY | O_NOFOLLOW`).
 *
 * - When `createMissing` is true, creates missing directory segments directly
 *   under the pinned parent FD before opening them with `O_NOFOLLOW`.
 * - When `allowMissing` is true (and `createMissing` is false), returns `null`
 *   if any segment does not exist (`ENOENT`).
 * - Throws `UnsafePathError` if any segment is a symlink or non-directory.
 *
 * Caller is responsible for closing the returned directory FD.
 */
function openDirChainNoFollow(
  rootDir: string,
  segments: string[],
  opts: { allowMissing?: boolean; createMissing?: boolean; rootFd?: number } = {},
): { fd: number; owned: boolean } | null {
  const absRoot = resolve(rootDir);
  let dirFd: number | null = null;
  let owned = false;
  if (opts.rootFd !== undefined) {
    dirFd = opts.rootFd;
    owned = false;
  } else {
    try {
      dirFd = openSync(absRoot, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0));
      owned = true;
    } catch (err: any) {
      if (opts.allowMissing && err && err.code === "ENOENT") return null;
      throw err;
    }
  }

  let displayPath = absRoot;
  for (const seg of segments) {
    displayPath = join(displayPath, seg);
    try {
      const nextFd = openDirStepNoFollow(dirFd, seg, displayPath);
      const prev = dirFd;
      const prevOwned = owned;
      dirFd = nextFd;
      owned = true;
      if (prevOwned) safeClose(prev);
    } catch (err: any) {
      if (err && err.code === "ENOENT") {
        if (opts.createMissing) {
          try {
            mkdirSync(`/proc/self/fd/${dirFd}/${seg}`);
          } catch (mkErr: any) {
            if (!mkErr || mkErr.code !== "EEXIST") {
              if (owned) safeClose(dirFd);
              throw mkErr;
            }
          }
          try {
            const nextFd = openDirStepNoFollow(dirFd, seg, displayPath);
            const prev = dirFd;
            const prevOwned = owned;
            dirFd = nextFd;
            owned = true;
            if (prevOwned) safeClose(prev);
            continue;
          } catch (retryErr) {
            if (owned) safeClose(dirFd);
            throw retryErr;
          }
        }
        if (owned) safeClose(dirFd);
        if (opts.allowMissing) return null;
      } else {
        if (owned) safeClose(dirFd);
      }
      throw err;
    }
  }
  return { fd: dirFd, owned };
}

/**
 * Verify every existing path component from `rootDir` down to `targetPath`
 * without following symlinks. Throws `UnsafePathError` on symlinks, non-directory
 * ancestors, or mismatched final file type.
 */
export function assertSafeSubpathNoSymlinks(
  rootDir: string,
  targetPath: string,
  opts: { allowMissing?: boolean; expectDir?: boolean } = {},
): void {
  const segments = splitRelativeSegments(rootDir, targetPath);
  const absRoot = resolve(rootDir);
  if (opts.expectDir) {
    const res = openDirChainNoFollow(rootDir, segments, { allowMissing: opts.allowMissing });
    if (res && res.owned) safeClose(res.fd);
    return;
  }
  const parentSegs = segments.slice(0, -1);
  const fileName = segments[segments.length - 1];
  const parent = openDirChainNoFollow(rootDir, parentSegs, { allowMissing: opts.allowMissing });
  if (parent === null) return;
  try {
    const finalPath = `/proc/self/fd/${parent.fd}/${fileName}`;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(finalPath);
    } catch (err: any) {
      if (err && err.code === "ENOENT" && opts.allowMissing) return;
      throw err;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new UnsafePathError(
        `expected regular file at ${join(absRoot, ...segments)} (found symlink or special file)`,
      );
    }
  } finally {
    if (parent.owned) safeClose(parent.fd);
  }
}

/**
 * Create a directory under `rootDir` step-by-step using pinned directory FDs
 * and `O_NOFOLLOW`, rejecting any symlink or non-directory ancestor BEFORE
 * creating or touching any child.
 */
export function ensureDirNoFollow(rootDir: string, targetDir: string): void {
  const segments = splitRelativeSegments(rootDir, targetDir);
  const res = openDirChainNoFollow(rootDir, segments, { createMissing: true });
  if (res && res.owned) safeClose(res.fd);
}

/**
 * Change ownership of a real directory under `rootDir` via pinned directory-FD
 * traversal (`O_DIRECTORY | O_NOFOLLOW`) and descriptor-based `fchownSync`.
 * Ignores non-root EPERM unless `{ strict: true }` is passed.
 */
export function chownDirNoFollow(
  rootDir: string,
  dirPath: string,
  uid: number,
  gid: number,
  opts: { strict?: boolean } = {},
): void {
  const segments = splitRelativeSegments(rootDir, dirPath);
  const res = openDirChainNoFollow(rootDir, segments, { allowMissing: false });
  if (res === null) return;
  try {
    try {
      fchownSync(res.fd, uid, gid);
    } catch (err) {
      if (opts.strict) throw err;
      /* non-root */
    }
  } finally {
    if (res.owned) safeClose(res.fd);
  }
}

/**
 * Atomically write UTF-8 `content` to `targetPath` via an exclusive (`O_EXCL | O_NOFOLLOW`),
 * randomized sibling temp file with restrictive permissions, looping until
 * every byte is written, propagating real `fsyncSync` failures (EIO/ENOSPC/EDQUOT),
 * and unlinking the temp file on any failure.
 *
 * When `opts.rootDir` is provided, anchors temp creation, existing-target
 * regular-file check, atomic rename, and error cleanup to the pinned parent
 * directory FD (`/proc/self/fd/<parentFd>`).
 */
export function atomicWriteFileExclusive(
  targetPath: string,
  content: string,
  opts: AtomicWriteOptions = {},
): void {
  const mode = opts.mode ?? 0o600;
  const writeChunk =
    opts.writeBufferFn ?? ((fd, buf, offset, len) => writeSync(fd, buf, offset, len));
  const syncFd = opts.fsyncFn ?? fsyncSync;
  const buf = Buffer.from(content, "utf-8");

  let parentFd: number | null = null;
  let parentOwned = false;
  let tmpOpPath: string;
  let destOpPath: string;

  if (opts.rootDir) {
    const segments = splitRelativeSegments(opts.rootDir, targetPath);
    const parentSegs = segments.slice(0, -1);
    const fileName = segments[segments.length - 1];
    const parent = openDirChainNoFollow(opts.rootDir, parentSegs, { allowMissing: false });
    if (parent === null) {
      throw new Error(`parent directory missing for ${targetPath}`);
    }
    parentFd = parent.fd;
    parentOwned = parent.owned;
    const basePrefix = `/proc/self/fd/${parentFd}`;
    destOpPath = `${basePrefix}/${fileName}`;
    // Refuse replacing an existing symlink, directory, or FIFO at the destination.
    try {
      const existingSt = lstatSync(destOpPath);
      if (existingSt.isSymbolicLink() || !existingSt.isFile()) {
        if (parentOwned) safeClose(parentFd);
        throw new UnsafePathError(
          `refusing to replace symlink or non-regular file at ${targetPath}`,
        );
      }
    } catch (err: any) {
      if (err instanceof UnsafePathError) throw err;
      if (!err || err.code !== "ENOENT") {
        if (parentOwned) safeClose(parentFd);
        throw err;
      }
    }
    const tmpName = opts.tmpPathFactory
      ? basename(opts.tmpPathFactory())
      : `.${fileName}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    tmpOpPath = `${basePrefix}/${tmpName}`;
  } else {
    const dir = dirname(targetPath);
    const fileName = basename(targetPath);
    destOpPath = targetPath;
    tmpOpPath = opts.tmpPathFactory
      ? opts.tmpPathFactory()
      : join(dir, `.${fileName}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  }

  let fd: number | null = null;
  let created = false;
  try {
    fd = openSync(
      tmpOpPath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0),
      mode,
    );
    created = true;
    let offset = 0;
    while (offset < buf.length) {
      const written = writeChunk(fd, buf, offset, buf.length - offset);
      if (!Number.isFinite(written) || written <= 0) {
        throw new Error(`short write to ${targetPath}: wrote ${offset} of ${buf.length} bytes`);
      }
      offset += written;
    }
    try { fchmodSync(fd, mode); } catch { /* ignore */ }
    if (opts.uid !== undefined && opts.gid !== undefined) {
      try {
        fchownSync(fd, opts.uid, opts.gid);
      } catch (chownErr: any) {
        const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
        if (isRoot || (chownErr?.code !== "EPERM" && chownErr?.code !== "EACCES")) {
          throw chownErr;
        }
      }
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
    renameSync(tmpOpPath, destOpPath);
    created = false;
    // Synchronize the containing directory so the renamed directory entry is
    // durable across sudden power loss (not just process interruption).
    let dirFdToSync = parentFd;
    let tempDirFd: number | null = null;
    try {
      if (dirFdToSync === null) {
        tempDirFd = openSync(
          dirname(targetPath),
          fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0),
        );
        dirFdToSync = tempDirFd;
      }
      syncFd(dirFdToSync);
    } catch (dirSyncErr: any) {
      if (!dirSyncErr || !FSYNC_UNSUPPORTED_CODES.has(String(dirSyncErr.code ?? ""))) {
        throw dirSyncErr;
      }
    } finally {
      if (tempDirFd !== null) safeClose(tempDirFd);
    }
  } catch (err) {
    if (fd !== null) {
      const toClose = fd;
      fd = null;
      safeClose(toClose);
    }
    if (created) {
      try { unlinkSync(tmpOpPath); } catch { /* ignore cleanup failure */ }
    }
    throw err;
  } finally {
    if (parentOwned) safeClose(parentFd);
  }
}

function openRegularFileNoFollow(
  rootDir: string,
  filePath: string,
  opts: { rootFd?: number } = {},
): number | null {
  const segments = splitRelativeSegments(rootDir, filePath);
  const parentSegs = segments.slice(0, -1);
  const fileName = segments[segments.length - 1];
  const parent = openDirChainNoFollow(rootDir, parentSegs, {
    allowMissing: true,
    rootFd: opts.rootFd,
  });
  if (parent === null) return null;

  const targetOpPath = `/proc/self/fd/${parent.fd}/${fileName}`;
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0) |
    (fsConstants.O_NOCTTY ?? 0);
  try {
    // Check file type via pinned parent FD before opening so special files such
    // as Unix-domain sockets (which fail open() with ENXIO) are classified as
    // UnsafePathError rather than ordinary read errors.
    try {
      const preSt = lstatSync(targetOpPath);
      if (preSt.isSymbolicLink() || !preSt.isFile()) {
        throw new UnsafePathError(`refusing symlink or non-regular file at ${filePath}`);
      }
    } catch (err: any) {
      if (err instanceof UnsafePathError) throw err;
      if (err && err.code === "ENOENT") return null;
      throw err;
    }

    let fd: number;
    try {
      fd = openSync(targetOpPath, flags);
    } catch (err: any) {
      if (err && err.code === "ENOENT") return null;
      if (
        err &&
        (err.code === "ELOOP" ||
          err.code === "ENXIO" ||
          err.code === "EISDIR" ||
          err.code === "ENOTDIR")
      ) {
        throw new UnsafePathError(`refusing symlink or non-regular file at ${filePath}`);
      }
      throw err;
    }
    const st = fstatSync(fd);
    if (!st.isFile()) {
      safeClose(fd);
      throw new UnsafePathError(`refusing non-regular file at ${filePath}`);
    }
    return fd;
  } finally {
    if (parent.owned) safeClose(parent.fd);
  }
}

/**
 * Read a regular file's raw bytes under `rootDir` using pinned directory FDs,
 * `O_NOFOLLOW | O_NONBLOCK | O_NOCTTY`, and `fstatSync().isFile()`.
 * Returns `null` on `ENOENT`; throws `UnsafePathError` on symlinks or FIFOs.
 */
export function readRegularFileBufferNoFollow(
  rootDir: string,
  filePath: string,
  opts?: { rootFd?: number },
): Buffer | null {
  let fd: number | null = null;
  try {
    fd = openRegularFileNoFollow(rootDir, filePath, opts);
    if (fd === null) return null;
    return readFileSync(fd);
  } finally {
    if (fd !== null) {
      const toClose = fd;
      fd = null;
      safeClose(toClose);
    }
  }
}

/**
 * Read a UTF-8 regular file under `rootDir` using pinned directory FDs,
 * `O_NOFOLLOW | O_NONBLOCK | O_NOCTTY`, and `fstatSync().isFile()`.
 * Returns `null` on `ENOENT`; throws `UnsafePathError` on symlinks or FIFOs.
 */
export function readRegularFileNoFollow(
  rootDir: string,
  filePath: string,
  opts?: { rootFd?: number },
): string | null {
  const buf = readRegularFileBufferNoFollow(rootDir, filePath, opts);
  return buf === null ? null : buf.toString("utf-8");
}

/**
 * Tighten permissions on a regular file under `rootDir` using pinned directory
 * FDs (`O_NOFOLLOW | O_NONBLOCK | O_NOCTTY`) and `fchmodSync`.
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
      safeClose(toClose);
    }
  }
}

/**
 * Open a regular file for writing/appending under `rootDir` via pinned parent
 * directory FDs (`O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY`).
 * Never follows symlinks, never blocks on FIFOs, and verifies `fstatSync(fd).isFile()`
 * BEFORE truncating so special files are never altered. Throws `UnsafePathError`
 * on symlinks, FIFOs, sockets, or directories.
 */
export function openRegularFileWriteNoFollow(
  rootDir: string,
  filePath: string,
  opts: { truncate: boolean; mode?: number; uid?: number; gid?: number },
): number {
  const segments = splitRelativeSegments(rootDir, filePath);
  const absRoot = resolve(rootDir);
  const fullPath = join(absRoot, ...segments);
  const parentSegs = segments.slice(0, -1);
  const fileName = segments[segments.length - 1];
  const parent = openDirChainNoFollow(rootDir, parentSegs, { allowMissing: false });
  if (parent === null) {
    throw new UnsafePathError(`parent directory missing for ${fullPath}`);
  }
  let fd: number | null = null;
  try {
    const mode = opts.mode ?? 0o600;
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      (opts.truncate ? 0 : fsConstants.O_APPEND) |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0) |
      (fsConstants.O_NOCTTY ?? 0);
    const targetOpPath = `/proc/self/fd/${parent.fd}/${fileName}`;
    try {
      fd = openSync(targetOpPath, flags, mode);
    } catch (err: any) {
      const code = err?.code;
      if (
        code === "ELOOP" ||
        code === "ENXIO" ||
        code === "EISDIR" ||
        code === "ENOTDIR"
      ) {
        throw new UnsafePathError(
          `refusing to open non-regular or symlinked file ${fullPath} (${code})`,
        );
      }
      if (code === "EACCES" || code === "EPERM") {
        let targetState: "exists" | "missing" | "unknown" = "exists";
        try {
          lstatSync(targetOpPath);
        } catch (statErr: any) {
          targetState = statErr?.code === "ENOENT" ? "missing" : "unknown";
        }
        const parentPath = dirname(fullPath);
        const msg =
          targetState === "exists"
            ? `Cannot open ${fullPath} for writing (${code}). Check file permissions or immutability; if a previous run used sudo, fix ownership with: sudo chown $(id -u):$(id -g) ${shellQuote(fullPath)}`
            : targetState === "missing"
              ? `Cannot create ${fullPath} (${code}). Check write permissions on ${parentPath}; if a previous run used sudo, fix directory ownership with: sudo chown $(id -u):$(id -g) ${shellQuote(parentPath)}`
              : `Cannot open or create ${fullPath} (${code}). Check permissions on ${parentPath} and ${fullPath}; if a previous run used sudo, fix ownership with: sudo chown $(id -u):$(id -g) ${shellQuote(parentPath)} ${shellQuote(fullPath)}`;
        const wrapped = new Error(msg, { cause: err }) as NodeJS.ErrnoException;
        wrapped.code = code;
        throw wrapped;
      }
      throw err;
    }
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new UnsafePathError(`expected regular file at ${fullPath}`);
    }
    if (st.nlink !== 1) {
      throw new UnsafePathError(
        `refusing hard-linked file at ${fullPath} (nlink=${st.nlink}); move it aside (for example: mv ${shellQuote(fullPath)} ${shellQuote(`${fullPath}.bak`)}) and retry`,
      );
    }
    if (opts.truncate) {
      ftruncateSync(fd, 0);
    }
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    try {
      fchmodSync(fd, mode);
    } catch (chmodErr: any) {
      if (isRoot || (chmodErr?.code !== "EPERM" && chmodErr?.code !== "EACCES")) {
        throw chmodErr;
      }
    }
    if (opts.uid !== undefined && opts.gid !== undefined) {
      try {
        fchownSync(fd, opts.uid, opts.gid);
      } catch (chownErr: any) {
        if (isRoot || (chownErr?.code !== "EPERM" && chownErr?.code !== "EACCES")) {
          throw chownErr;
        }
      }
    }
    const resultFd = fd;
    fd = null;
    return resultFd;
  } finally {
    if (fd !== null) safeClose(fd);
    if (parent.owned) safeClose(parent.fd);
  }
}
