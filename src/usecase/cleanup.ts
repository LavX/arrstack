import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { exec } from "../lib/exec.js";
import { shellQuote } from "../lib/shell.js";
import { readRegularFileNoFollow } from "../lib/fs.js";
import {
  cleanupBazarrManagedOci,
  validateBazarrOciOwnerPath,
  type ExecFn,
  type OciCleanupResult,
} from "../wiring/bazarr-oci.js";
import { resolveComposeProjectName } from "../wiring/bazarr-legacy.js";
import { EXTRA_STORAGE_SUBDIRS, PRIMARY_STORAGE_SUBDIRS } from "../storage/layout.js";

const PURGE_ENTRIES = [
  "state.json",
  "state.json.tmp",
  "admin.txt",
  "docker-compose.yml",
  ".env",
  "Caddyfile",
  "FIRST-RUN.md",
  "install.log",
  "config",
  "caddy",
] as const;

const STATE_TMP_FILE_RE = /^\.state\.json\.\d+\.[0-9a-f]{16}\.tmp$/;

export function ociOwnerIdPath(installDir: string): string {
  return join(installDir, "config", "bazarr", "provider_hub", "oci_owner_id");
}

// Reject Unicode control characters (C0, DEL, C1), Unicode line/paragraph
// separators (U+2028, U+2029), and YAML-disallowed noncharacters (U+FFFE, U+FFFF),
// which Go's YAML parser rejects or treats as line breaks.
const CONTROL_CHAR_RE = /[\p{Cc}\u2028\u2029\ufffe\uffff]/u;

type CanonicalizeResult =
  | { ok: true; path: string }
  | { ok: false; error: string };

function canonicalizePathStrict(targetPath: string): CanonicalizeResult {
  const abs = resolve(targetPath);
  const trailing: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const real = realpathSync(cur);
      return {
        ok: true,
        path: trailing.length > 0 ? join(real, ...trailing.reverse()) : real,
      };
    } catch (err: any) {
      const code = err?.code;
      // Only walk up to parent when the deeper component genuinely does not exist.
      // Permission errors (EACCES/EPERM), symlink loops (ELOOP), or I/O failures
      // make the real target unverifiable and must fail closed.
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return {
          ok: false,
          error: `could not verify canonical path '${targetPath}' (${code ?? err?.message ?? String(err)})`,
        };
      }
      const parent = dirname(cur);
      if (parent === cur) return { ok: true, path: abs };
      trailing.push(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      cur = parent;
    }
  }
}

function expandTildePath(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

const PARENT_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

export function hasParentTraversalSegment(p: string): boolean {
  return PARENT_TRAVERSAL_RE.test(p);
}

/**
 * Validate `installDir` against characters that break Docker Compose volume
 * specs or trigger unintended Compose variable interpolation (`$`, `:`,
 * Unicode control characters, blank/whitespace-padded strings, and explicit
 * `..` traversal segments). Pass `{ requireAbsolute: true }` for persisted
 * `state.json` values; pass `{ allowDotDot: true }` only for raw CLI inputs
 * immediately prior to `path.resolve()`.
 */
export function validateInstallDirPath(
  installDir: unknown,
  opts: { requireAbsolute?: boolean; allowDotDot?: boolean } = {},
): string | null {
  if (typeof installDir !== "string" || installDir.length === 0 || !installDir.trim()) {
    return `Install directory path cannot be empty or whitespace-only.`;
  }
  if (installDir !== installDir.trim()) {
    return `Install directory path '${installDir}' must not contain leading or trailing whitespace.`;
  }
  if (CONTROL_CHAR_RE.test(installDir)) {
    return `Install directory path '${installDir}' must not contain control characters.`;
  }
  if (installDir.includes("$")) {
    return `Install directory path '${installDir}' must not contain '$' (Docker Compose variable interpolation is not allowed in install paths).`;
  }
  if (installDir.includes(":")) {
    return `Install directory path '${installDir}' must not contain ':' (Docker cannot bind-mount host paths containing colons).`;
  }
  if (!opts.allowDotDot && hasParentTraversalSegment(installDir)) {
    return `Install directory path '${installDir}' must not contain '..' path segments.`;
  }
  if (opts.requireAbsolute && !isAbsolute(installDir)) {
    return `Install directory path '${installDir}' must be an absolute path.`;
  }
  return null;
}

/**
 * Validate that all configured media paths (`storage_root` and `extra_paths`)
 * are nonblank, untrimmed-clean, control-char-free, colon-free, non-interpolated
 * (no `$`), free of `..` traversal segments, and explicit absolute paths (not
 * relative `./...` and not unexpanded `~`).
 */
export function validateAbsoluteMediaPaths(
  mediaPaths: ReadonlyArray<string | undefined | null>,
): string | null {
  for (const rawPath of mediaPaths) {
    if (typeof rawPath !== "string" || rawPath.length === 0 || !rawPath.trim()) {
      return `Configured media path cannot be empty or whitespace-only.`;
    }
    if (rawPath !== rawPath.trim()) {
      return (
        `Configured media path '${rawPath}' must not contain leading or trailing whitespace. ` +
        `Run 'arrstack install' and set an exact absolute path, or edit state.json.`
      );
    }
    if (CONTROL_CHAR_RE.test(rawPath)) {
      return `Configured media path '${rawPath}' must not contain control characters.`;
    }
    if (rawPath.includes("$")) {
      return (
        `Configured media path '${rawPath}' must not contain '$' (Docker Compose variable interpolation is not allowed in media paths). ` +
        `Run 'arrstack install' and set storage_root/extra_paths to the expanded absolute path, or edit state.json.`
      );
    }
    if (rawPath.includes(":")) {
      return (
        `Configured media path '${rawPath}' must not contain ':' (Docker cannot bind-mount host paths containing colons). ` +
        `Run 'arrstack install' and pick a path without ':', or edit state.json.`
      );
    }
    if (hasParentTraversalSegment(rawPath)) {
      return (
        `Configured media path '${rawPath}' must not contain '..' traversal segments (use the canonical absolute path without '..').`
      );
    }
    if (!isAbsolute(rawPath)) {
      return (
        `Configured media path '${rawPath}' must be an absolute path (for example '${join(homedir(), "arrstack", "data")}' or '/mnt/media'). ` +
        `Relative and '~' paths are not allowed.`
      );
    }
  }
  return null;
}

const DERIVED_MEDIA_SUBDIRS = Array.from(
  new Set<string>([...PRIMARY_STORAGE_SUBDIRS, ...EXTRA_STORAGE_SUBDIRS]),
);

/**
 * Verify that none of the configured media paths (`storage_root` or
 * `extra_paths`), nor any installer-managed derived subdirectory under them
 * (`media`, `media/tv`, `media/movies`, `torrents/*`, `transcode_cache`, `tv`,
 * `movies`), is blank/padded, contains control chars/colons/`$`, fails strict
 * canonicalization (e.g. EACCES/ELOOP), or falls inside any recursive purge
 * target under `installDir` (notably `config/` and `caddy/`, or any other entry
 * in `PURGE_ENTRIES`).
 *
 * Returns a descriptive error string when a conflict or unverifiable path is
 * detected, or `null`.
 */
export function findMediaPurgeConflict(
  installDir: string,
  mediaPaths: ReadonlyArray<string | undefined | null>,
): string | null {
  if (hasParentTraversalSegment(installDir)) {
    return `Install directory path '${installDir}' contains '..' traversal segments and cannot be verified safe for purge.`;
  }
  const absInstallDir = resolve(installDir);
  const purgeTargets: Array<{ entry: string; lexical: string; canonical: string }> = [];
  for (const entry of PURGE_ENTRIES) {
    const lexical = resolve(absInstallDir, entry);
    const can = canonicalizePathStrict(lexical);
    if (!can.ok) {
      return `Cannot verify purge target '${join(installDir, entry)}': ${can.error}.`;
    }
    purgeTargets.push({ entry, lexical, canonical: can.path });
  }

  const checkCandidate = (
    displayPath: string,
    lexMedia: string,
    parentRoot?: string,
  ): string | null => {
    const can = canonicalizePathStrict(lexMedia);
    if (!can.ok) {
      return (
        `Cannot verify media path '${displayPath}' is safe from purge: ${can.error}. ` +
        `Ensure the path is accessible before running destructive operations.`
      );
    }
    const canMedia = can.path;
    for (const target of purgeTargets) {
      const lexOverlap =
        lexMedia === target.lexical || lexMedia.startsWith(target.lexical + sep);
      const canOverlap =
        canMedia === target.canonical || canMedia.startsWith(target.canonical + sep);
      if (lexOverlap || canOverlap) {
        if (parentRoot) {
          return (
            `Derived media subdirectory '${displayPath}' of '${parentRoot}' resolves to '${canMedia}', which falls inside purge target '${join(installDir, target.entry)}'. ` +
            `Place media outside '<install-dir>/config/' and '<install-dir>/caddy/' (for example '${join(installDir, "data")}' or a separate drive).`
          );
        }
        return (
          `Configured media path '${displayPath}' falls inside purge target '${join(installDir, target.entry)}'. ` +
          `Place media outside '<install-dir>/config/' and '<install-dir>/caddy/' (for example '${join(installDir, "data")}' or a separate drive).`
        );
      }
    }
    return null;
  };

  for (const rawPath of mediaPaths) {
    if (typeof rawPath !== "string" || rawPath.length === 0 || !rawPath.trim()) {
      return `Configured media path cannot be empty or whitespace-only.`;
    }
    if (rawPath !== rawPath.trim()) {
      return (
        `Configured media path '${rawPath}' must not contain leading or trailing whitespace. ` +
        `Run 'arrstack install' and set an exact absolute path, or edit state.json.`
      );
    }
    if (CONTROL_CHAR_RE.test(rawPath)) {
      return `Configured media path '${rawPath}' must not contain control characters.`;
    }
    if (rawPath.includes("$")) {
      return (
        `Configured media path '${rawPath}' contains '$' (Docker Compose variable interpolation); ` +
        `media paths cannot be verified safe from purge while using variable interpolation. ` +
        `Run 'arrstack install' and set storage_root/extra_paths to the expanded absolute path, or edit state.json.`
      );
    }
    if (rawPath.includes(":")) {
      return (
        `Configured media path '${rawPath}' contains ':' (Docker cannot bind-mount host paths containing colons). ` +
        `Run 'arrstack install' and pick a path without ':', or edit state.json.`
      );
    }
    if (hasParentTraversalSegment(rawPath)) {
      return (
        `Configured media path '${rawPath}' contains '..' traversal segments; ` +
        `media paths cannot be verified safe from purge before symlink resolution. ` +
        `Set storage_root/extra_paths to the canonical absolute path without '..' in state.json.`
      );
    }
    const expanded = expandTildePath(rawPath);
    // Check resolution relative to installDir (Compose project dir) AND cwd.
    const rootCandidates = isAbsolute(expanded)
      ? [resolve(expanded)]
      : [resolve(absInstallDir, expanded), resolve(expanded)];
    for (const rootLex of rootCandidates) {
      const rootConflict = checkCandidate(rawPath, rootLex);
      if (rootConflict) return rootConflict;
      for (const sub of DERIVED_MEDIA_SUBDIRS) {
        const subLex = join(rootLex, sub);
        const subConflict = checkCandidate(join(rawPath, sub), subLex, rawPath);
        if (subConflict) return subConflict;
      }
    }
  }
  return null;
}

export type PinnedMediaInspectResult =
  | { status: "absent" }
  | { status: "ok"; paths: string[] }
  | { status: "unverifiable"; error: string };

/**
 * Inspect `storage_root` and `extra_paths` from `state.json` via the pinned
 * root FD, strictly distinguishing a genuinely absent `state.json` from an
 * existing file that is unreadable, unsafe (symlink/FIFO/socket), malformed
 * JSON, or missing/invalid `storage_root` or `extra_paths`.
 */
export function inspectMediaPathsFromPinnedState(
  installDir: string,
  pinnedRoot: PinnedInstallRoot,
): PinnedMediaInspectResult {
  const statePath = join(installDir, "state.json");
  let raw: string | null;
  try {
    raw = readRegularFileNoFollow(installDir, statePath, {
      rootFd: pinnedRoot.fd,
    });
  } catch (err: any) {
    return {
      status: "unverifiable",
      error: `could not safely read ${statePath}: ${err?.message ?? String(err)}`,
    };
  }
  if (raw === null) {
    return { status: "absent" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    return {
      status: "unverifiable",
      error: `${statePath} is not valid JSON (${err?.message ?? String(err)})`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      status: "unverifiable",
      error: `${statePath} is not a JSON object`,
    };
  }
  const obj = parsed as { storage_root?: unknown; extra_paths?: unknown };
  if (
    typeof obj.storage_root !== "string" ||
    !obj.storage_root.trim() ||
    obj.storage_root !== obj.storage_root.trim()
  ) {
    return {
      status: "unverifiable",
      error: `${statePath} is missing a valid storage_root`,
    };
  }
  const paths: string[] = [obj.storage_root];
  if (obj.extra_paths !== undefined) {
    if (!Array.isArray(obj.extra_paths)) {
      return {
        status: "unverifiable",
        error: `${statePath} has an invalid extra_paths field`,
      };
    }
    for (const p of obj.extra_paths) {
      if (typeof p !== "string" || !p.trim() || p !== p.trim()) {
        return {
          status: "unverifiable",
          error: `${statePath} has an invalid blank or whitespace-padded entry in extra_paths`,
        };
      }
      paths.push(p);
    }
  }
  return { status: "ok", paths };
}

export function hasPinnedOciOwnerId(pinnedRoot: PinnedInstallRoot): boolean {
  return pathExistsNoFollow(
    `/proc/self/fd/${pinnedRoot.fd}/config/bazarr/provider_hub/oci_owner_id`,
  );
}

export interface PinnedInstallRoot {
  fd: number;
  readable: boolean;
  dev: number;
  ino: number;
  absPath: string;
  close: () => void;
}

export interface PurgeOptions {
  /**
   * When Bazarr+ managed OCI cleanup was incomplete (e.g. Docker daemon failed
   * or oci_owner_id was unreadable/malformed), preserve oci_owner_id IN PLACE on
   * disk so owner-scoped orphan cleanup remains possible even if the file cannot
   * be read by the current user.
   */
  preserveOciOwnerId?: boolean;
  /**
   * Pre-opened pinned root descriptor acquired BEFORE destructive teardown so
   * purge never reopens `installDir` by pathname. Caller retains ownership and
   * closes it in `finally`.
   */
  pinnedRoot?: PinnedInstallRoot;
  /**
   * Optional test hook invoked immediately before inspecting/removing each child
   * entry during pinned traversal (used for deterministic ancestor-replacement
   * regression tests).
   */
  onBeforeRemoveChild?: (logicalPath: string) => void;
  /**
   * Optional override for `/proc/self/mountinfo` contents (for deterministic unit
   * tests of mount-boundary detection).
   */
  mountInfoText?: string;
  /**
   * Optional override for resolving a directory FD's Linux mount ID (for
   * deterministic unit tests of same-filesystem bind-mount traversal guards).
   */
  getFdMountId?: (fd: number, logicalPath: string) => number | null;
}

export type PreservedReason = "oci_owner" | "mount_boundary" | "permission" | "other";

export interface PreservedEntry {
  path: string;
  reason: PreservedReason;
}

export interface PurgeDetailedResult {
  removed: string[];
  preserved: string[];
  preservedReasons: PreservedEntry[];
  partial: boolean;
}

const OCI_OWNER_KEEP_SEGMENTS = ["bazarr", "provider_hub", "oci_owner_id"] as const;
// Linux O_PATH (010000000 octal = 0x200000 on x86_64 and arm64) lets us pin a
// directory FD for mode 0300 (write+search, non-readable) roots without falling
// back to unpinned absolute paths.
const LINUX_O_PATH =
  process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64")
    ? 0o10000000
    : null;

function safeCloseFd(fd: number | null): void {
  if (fd === null) return;
  try {
    closeSync(fd);
  } catch {
    /* ignore */
  }
}

function pathExistsNoFollow(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch (err: any) {
    if (err && err.code === "ENOENT") return false;
    // Permission or other stat error means something is there; treat as present.
    return true;
  }
}

function decodeMountinfoPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, oct: string) =>
    String.fromCharCode(parseInt(oct, 8)),
  );
}

/**
 * Inspect Linux `/proc/self/mountinfo` to detect any mounted filesystem or
 * same-filesystem bind mount at or beneath any purge target in `installDir`
 * (including randomized `STATE_TMP_FILE_RE` immediate children).
 * Returns a human-readable refusal message when a mount intersects a purge
 * target (or when mount info cannot be verified on Linux), or `null` if safe.
 */
export function findMountedPurgeConflict(
  installDir: string,
  mountInfoText?: string,
): string | null {
  let rawMountInfo: string;
  if (mountInfoText !== undefined) {
    rawMountInfo = mountInfoText;
  } else {
    if (process.platform !== "linux") return null;
    try {
      rawMountInfo = readFileSync("/proc/self/mountinfo", "utf-8");
    } catch (err: any) {
      return `could not inspect /proc/self/mountinfo to verify no mounts exist beneath purge targets (${err?.message ?? String(err)})`;
    }
  }

  const canon = canonicalizePathStrict(installDir);
  if (!canon.ok) {
    return canon.error;
  }

  const rootVariants = new Set<string>([canon.path, resolve(installDir)]);
  const purgeTargets: string[] = [];
  for (const root of rootVariants) {
    for (const entry of PURGE_ENTRIES) {
      purgeTargets.push(join(root, entry));
    }
  }

  for (const rawLine of rawMountInfo.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const fields = line.split(" ");
    if (fields.length < 5) continue;
    const mountPoint = decodeMountinfoPath(fields[4]);
    for (const target of purgeTargets) {
      if (mountPoint === target || mountPoint.startsWith(`${target}/`)) {
        return (
          `mounted path '${mountPoint}' is at or beneath purge target '${target}'. ` +
          `Unmount external mounts before running '--fresh' or 'uninstall --purge'.`
        );
      }
    }
    for (const root of rootVariants) {
      if (mountPoint.startsWith(`${root}/`)) {
        const rel = mountPoint.slice(root.length + 1);
        if (!rel.includes("/") && STATE_TMP_FILE_RE.test(rel)) {
          return (
            `mounted path '${mountPoint}' matches a purgeable state temporary file. ` +
            `Unmount external mounts before running '--fresh' or 'uninstall --purge'.`
          );
        }
      }
    }
  }
  return null;
}

export function readFdMountId(fd: number): number | null {
  try {
    const info = readFileSync(`/proc/self/fdinfo/${fd}`, "utf-8");
    const m = info.match(/^mnt_id:\s*(\d+)$/m);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

interface MountGuardContext {
  rootDev: number;
  rootMountId: number | null;
  getFdMountId: (fd: number, logicalPath: string) => number | null;
}

function classifyFsErrorReason(err: any): PreservedReason {
  const code = err?.code;
  return code === "EACCES" || code === "EPERM" ? "permission" : "other";
}

function recordPreserved(
  preserved: string[],
  preservedReasons: PreservedEntry[],
  logicalPath: string,
  reason: PreservedReason,
): void {
  preserved.push(logicalPath);
  preservedReasons.push({ path: logicalPath, reason });
}

/**
 * Recursively remove contents of an already-opened directory descriptor `dirFd`,
 * keeping ancestor descriptors open throughout traversal and executing every
 * child `lstat`, `open(O_DIRECTORY | O_NOFOLLOW)`, `readdir`, `unlink`, and
 * `rmdir` via `/proc/self/fd/<dirFd>/<child>`.
 *
 * When `keepSegments` is non-null, preserves the entry matching `keepSegments`
 * and its ancestor directories in place (works even if the preserved file is
 * mode 000 or owned by root) and never follows a symlink along the preserved
 * chain. Returns `true` if any descendant was preserved (kept, crossed a mount
 * boundary, or unremovable).
 */
function removeDirContentsPinned(
  dirFd: number,
  logicalDirPath: string,
  keepSegments: readonly string[] | null,
  preserved: string[],
  preservedReasons: PreservedEntry[],
  mountGuard: MountGuardContext,
  onBeforeRemoveChild?: (logicalPath: string) => void,
): boolean {
  let entries: string[];
  try {
    entries = readdirSync(`/proc/self/fd/${dirFd}`);
  } catch (err: any) {
    recordPreserved(preserved, preservedReasons, logicalDirPath, classifyFsErrorReason(err));
    return true;
  }

  const nextKeepName = keepSegments !== null && keepSegments.length > 0 ? keepSegments[0] : null;
  const nextKeepRest = keepSegments !== null && keepSegments.length > 0 ? keepSegments.slice(1) : null;

  let anyPreserved = false;
  for (const child of entries) {
    const childKeep = nextKeepName !== null && child === nextKeepName ? nextKeepRest : null;
    if (
      removeEntryPinned(
        dirFd,
        child,
        join(logicalDirPath, child),
        childKeep,
        preserved,
        preservedReasons,
        mountGuard,
        onBeforeRemoveChild,
      )
    ) {
      anyPreserved = true;
    }
  }
  return anyPreserved;
}

/**
 * Remove child `name` under pinned directory FD `parentFd` without ever
 * resolving symlinks, crossing mount boundaries (including same-filesystem
 * bind mounts via Linux `mnt_id`), or re-walking string paths from the root.
 *
 * Returns `true` if `name` (or any descendant) was preserved (kept, crossed a
 * mount boundary, or failed to delete, such as root-owned Caddy EACCES),
 * `false` if `name` is gone.
 */
function removeEntryPinned(
  parentFd: number,
  name: string,
  logicalPath: string,
  keepSegments: readonly string[] | null,
  preserved: string[],
  preservedReasons: PreservedEntry[],
  mountGuard: MountGuardContext,
  onBeforeRemoveChild?: (logicalPath: string) => void,
): boolean {
  onBeforeRemoveChild?.(logicalPath);
  const childOpPath = `/proc/self/fd/${parentFd}/${name}`;

  if (keepSegments !== null && keepSegments.length === 0) {
    recordPreserved(preserved, preservedReasons, logicalPath, "oci_owner");
    return true;
  }

  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(childOpPath);
  } catch (err: any) {
    if (err && err.code === "ENOENT") return false;
    recordPreserved(preserved, preservedReasons, logicalPath, classifyFsErrorReason(err));
    return true;
  }

  // Symlink or non-directory (regular file, FIFO, socket, etc.).
  if (st.isSymbolicLink() || !st.isDirectory()) {
    if (keepSegments !== null) {
      // Never traverse or remove a symlink/non-directory on the preserved chain.
      recordPreserved(preserved, preservedReasons, logicalPath, "oci_owner");
      return true;
    }
    try {
      unlinkSync(childOpPath);
      return false;
    } catch (err: any) {
      if (err && err.code === "ENOENT") return false;
      recordPreserved(preserved, preservedReasons, logicalPath, classifyFsErrorReason(err));
      return true;
    }
  }

  // Real directory: open with O_DIRECTORY | O_NOFOLLOW to pin its inode.
  let dirFd: number;
  try {
    dirFd = openSync(
      childOpPath,
      fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0),
    );
  } catch (err: any) {
    if (err && err.code === "ENOENT") return false;
    if (err && (err.code === "ELOOP" || err.code === "ENOTDIR") && keepSegments === null) {
      // Raced from directory to symlink/file: unlink the entry itself without following.
      try {
        unlinkSync(childOpPath);
        return false;
      } catch (uErr: any) {
        if (uErr && uErr.code === "ENOENT") return false;
        recordPreserved(preserved, preservedReasons, logicalPath, classifyFsErrorReason(uErr));
        return true;
      }
    }
    recordPreserved(preserved, preservedReasons, logicalPath, classifyFsErrorReason(err));
    return true;
  }

  let anyPreserved = false;
  try {
    // Stop at mount boundaries (both cross-filesystem via dev and same-filesystem
    // bind mounts via Linux fdinfo mnt_id) so external mounted data is never deleted.
    let childDev: number;
    try {
      childDev = fstatSync(dirFd).dev;
    } catch (err: any) {
      recordPreserved(preserved, preservedReasons, logicalPath, classifyFsErrorReason(err));
      return true;
    }
    const childMountId = mountGuard.getFdMountId(dirFd, logicalPath);
    if (
      childDev !== mountGuard.rootDev ||
      (mountGuard.rootMountId !== null &&
        (childMountId === null || childMountId !== mountGuard.rootMountId))
    ) {
      recordPreserved(preserved, preservedReasons, logicalPath, "mount_boundary");
      return true;
    }

    anyPreserved = removeDirContentsPinned(
      dirFd,
      logicalPath,
      keepSegments,
      preserved,
      preservedReasons,
      mountGuard,
      onBeforeRemoveChild,
    );
  } finally {
    safeCloseFd(dirFd);
  }

  if (anyPreserved) {
    return true;
  }

  try {
    rmdirSync(childOpPath);
    return false;
  } catch (err: any) {
    if (err && err.code === "ENOENT") return false;
    recordPreserved(preserved, preservedReasons, logicalPath, classifyFsErrorReason(err));
    return true;
  }
}

type PinnedRootResult =
  | { status: "ok"; fd: number; readable: boolean }
  | { status: "missing" }
  | { status: "unpinnable" };

function openRootDirPinned(absInstallDir: string): PinnedRootResult {
  try {
    const fd = openSync(absInstallDir, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0));
    return { status: "ok", fd, readable: true };
  } catch (err: any) {
    if (err && err.code === "ENOENT") {
      return { status: "missing" };
    }
    if (
      LINUX_O_PATH !== null &&
      err &&
      (err.code === "EACCES" || err.code === "EPERM")
    ) {
      try {
        const fd = openSync(absInstallDir, LINUX_O_PATH | (fsConstants.O_DIRECTORY ?? 0));
        return { status: "ok", fd, readable: false };
      } catch (oPathErr: any) {
        if (oPathErr && oPathErr.code === "ENOENT") {
          return { status: "missing" };
        }
        return { status: "unpinnable" };
      }
    }
    return { status: "unpinnable" };
  }
}

export type PinInstallRootResult =
  | { status: "ok"; root: PinnedInstallRoot }
  | { status: "missing" }
  | { status: "unpinnable" };

/**
 * Pin the intended install root directory to an open directory FD (falling back
 * to Linux `O_PATH | O_DIRECTORY` on mode 0300 unreadable roots) and capture
 * its `(dev, ino)` identity before asynchronous teardown begins.
 */
export function pinInstallRoot(installDir: string): PinInstallRootResult {
  const absPath = resolve(installDir);
  const opened = openRootDirPinned(absPath);
  if (opened.status !== "ok") return opened;
  try {
    const st = fstatSync(opened.fd);
    let closed = false;
    return {
      status: "ok",
      root: {
        fd: opened.fd,
        readable: opened.readable,
        dev: st.dev,
        ino: st.ino,
        absPath,
        close: () => {
          if (closed) return;
          closed = true;
          safeCloseFd(opened.fd);
        },
      },
    };
  } catch {
    safeCloseFd(opened.fd);
    return { status: "unpinnable" };
  }
}

/**
 * Verify that `installDir` still resolves to the exact same `(dev, ino)` as the
 * descriptor pinned prior to teardown. Preserves legitimate aliases (such as
 * `/home` <-> `/var/home`) while aborting if the root was replaced with another
 * directory or symlink during Docker/OCI teardown.
 */
export function assertInstallRootUnchanged(
  pinned: PinnedInstallRoot,
  installDir: string,
): void {
  let cur: ReturnType<typeof statSync>;
  try {
    cur = statSync(pinned.absPath);
  } catch (err: any) {
    throw new Error(
      `Cannot proceed with destructive teardown: install directory ${installDir} is no longer accessible or changed identity during teardown (${err?.message ?? err}).`,
    );
  }
  if (!cur.isDirectory() || cur.dev !== pinned.dev || cur.ino !== pinned.ino) {
    throw new Error(
      `Cannot proceed with destructive teardown: install directory ${installDir} changed identity during teardown. Aborting to avoid operating on a replaced directory.`,
    );
  }
}

export async function purgeInstallDirDetailed(
  installDir: string,
  opts: PurgeOptions = {},
): Promise<PurgeDetailedResult> {
  const absInstallDir = resolve(installDir);

  const mountConflict = findMountedPurgeConflict(installDir, opts.mountInfoText);
  if (mountConflict) {
    throw new Error(`Cannot safely purge ${installDir}: ${mountConflict}`);
  }

  const removed: string[] = [];
  const preserved: string[] = [];
  const preservedReasons: PreservedEntry[] = [];
  let partial = false;

  let ownedRootFd: number | null = null;
  let rootFd: number;
  let rootReadable: boolean;

  if (opts.pinnedRoot) {
    rootFd = opts.pinnedRoot.fd;
    rootReadable = opts.pinnedRoot.readable;
  } else {
    const root = openRootDirPinned(absInstallDir);
    if (root.status === "missing") {
      return { removed, preserved, preservedReasons, partial };
    }
    if (root.status === "unpinnable") {
      // Refuse unpinned absolute-path deletions when the install root cannot be
      // pinned to a directory FD; report a partial purge instead.
      return {
        removed,
        preserved: [installDir],
        preservedReasons: [{ path: absInstallDir, reason: "other" }],
        partial: true,
      };
    }
    ownedRootFd = root.fd;
    rootFd = root.fd;
    rootReadable = root.readable;
  }

  try {
    // Verify /proc/self/fd is mounted and usable before traversing; never report
    // a silent no-op purge if /proc is unavailable.
    try {
      lstatSync(`/proc/self/fd/${rootFd}`);
    } catch (err: any) {
      throw new Error(
        `Cannot safely purge ${installDir}: /proc/self/fd is unavailable (${err?.message ?? err}).`,
      );
    }

    const rootDev = fstatSync(rootFd).dev;
    const getFdMountId = opts.getFdMountId ?? ((fd: number) => readFdMountId(fd));
    const rootMountId = getFdMountId(rootFd, absInstallDir);
    if (process.platform === "linux" && rootMountId === null) {
      throw new Error(
        `Cannot safely purge ${installDir}: could not read Linux mount ID from /proc/self/fdinfo/${rootFd}.`,
      );
    }
    const mountGuard: MountGuardContext = { rootDev, rootMountId, getFdMountId };

    const shouldKeepInPlace =
      Boolean(opts.preserveOciOwnerId) &&
      pathExistsNoFollow(`/proc/self/fd/${rootFd}/config/bazarr/provider_hub/oci_owner_id`);

    for (const entry of PURGE_ENTRIES) {
      const target = join(installDir, entry);
      const absTarget = join(absInstallDir, entry);
      const keepSegs =
        shouldKeepInPlace && entry === "config" ? OCI_OWNER_KEEP_SEGMENTS : null;

      if (!pathExistsNoFollow(`/proc/self/fd/${rootFd}/${entry}`)) {
        continue;
      }
      const kept = removeEntryPinned(
        rootFd,
        entry,
        absTarget,
        keepSegs,
        preserved,
        preservedReasons,
        mountGuard,
        opts.onBeforeRemoveChild,
      );
      if (kept) {
        partial = true;
      } else {
        removed.push(target);
      }
    }

    // Also remove any orphaned randomized state temp FILES created by writeState().
    // Restrict strictly to regular files so an unexpected directory or symlink
    // matching STATE_TMP_FILE_RE is never recursively deleted.
    if (rootReadable) {
      try {
        for (const name of readdirSync(`/proc/self/fd/${rootFd}`)) {
          if (!STATE_TMP_FILE_RE.test(name)) continue;
          const target = join(installDir, name);
          const absTarget = join(absInstallDir, name);
          const tmpOpPath = `/proc/self/fd/${rootFd}/${name}`;
          let st: ReturnType<typeof lstatSync>;
          try {
            st = lstatSync(tmpOpPath);
          } catch (stErr: any) {
            if (stErr && stErr.code === "ENOENT") continue;
            partial = true;
            recordPreserved(preserved, preservedReasons, absTarget, classifyFsErrorReason(stErr));
            continue;
          }
          if (st.isSymbolicLink() || !st.isFile()) {
            partial = true;
            recordPreserved(preserved, preservedReasons, absTarget, "other");
            continue;
          }
          try {
            unlinkSync(tmpOpPath);
            removed.push(target);
          } catch (uErr: any) {
            if (uErr && uErr.code === "ENOENT") continue;
            partial = true;
            recordPreserved(preserved, preservedReasons, absTarget, classifyFsErrorReason(uErr));
          }
        }
      } catch (err: any) {
        if (!err || err.code !== "ENOENT") {
          partial = true;
          recordPreserved(preserved, preservedReasons, absInstallDir, classifyFsErrorReason(err));
        }
      }
    } else {
      // Unreadable installDir (e.g. mode 0300 opened via O_PATH): known entries
      // were purged safely through the pinned FD, but randomized temp files could
      // not be enumerated, so report a partial purge with installDir preserved.
      partial = true;
      recordPreserved(preserved, preservedReasons, absInstallDir, "permission");
    }
  } finally {
    safeCloseFd(ownedRootFd);
  }

  return { removed, preserved, preservedReasons, partial };
}

export async function purgeInstallDir(
  installDir: string,
  opts: PurgeOptions = {},
): Promise<string[]> {
  const res = await purgeInstallDirDetailed(installDir, opts);
  return res.removed;
}

/**
 * Independently verify via Compose working-directory label that zero containers
 * belonging to `installDir` remain on the Docker daemon (including orphans
 * omitted from the current docker-compose.yml).
 */
async function assertNoWorkingDirContainers(
  installDir: string,
  run: ExecFn,
  context: string,
): Promise<void> {
  // List all Compose-managed containers with their working_dir label and
  // canonicalize BOTH the requested installDir AND each container's label path
  // so path aliases (e.g. /home <-> /var/home on Fedora Atomic) match in BOTH
  // directions with a single Docker call.
  const targetPaths = new Set<string>([resolve(installDir)]);
  try {
    targetPaths.add(realpathSync(installDir));
  } catch {
    // Directory may not exist; lexical spelling alone is fine.
  }

  const ps = await run(
    [
      "docker",
      "ps",
      "-a",
      "--filter",
      "label=com.docker.compose.project.working_dir",
      "--format",
      '{"id":{{json .ID}},"dir":{{json (.Label "com.docker.compose.project.working_dir")}}}',
    ],
    { timeoutMs: 15_000 },
  );
  if (!ps.ok) {
    throw new Error(
      `Cannot proceed with destructive teardown: ${context}; could not verify containers stopped (${ps.stderr.trim() || `exit ${ps.code}`}). ` +
        `Stop the stack cleanly first so running services and config/ are not corrupted.`,
    );
  }
  const matchingIds: string[] = [];
  for (const line of ps.stdout.split(/\r?\n/)) {
    if (line === "") continue;
    let parsed: { id?: unknown; dir?: unknown };
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(
        `Cannot proceed with destructive teardown: ${context}; could not parse docker ps output while verifying containers stopped. ` +
          `Stop the stack cleanly first so running services and config/ are not corrupted.`,
      );
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.id !== "string" ||
      !parsed.id ||
      typeof parsed.dir !== "string" ||
      !parsed.dir
    ) {
      throw new Error(
        `Cannot proceed with destructive teardown: ${context}; malformed docker ps record while verifying containers stopped. ` +
          `Stop the stack cleanly first so running services and config/ are not corrupted.`,
      );
    }
    const labelDir = parsed.dir;
    const labelResolved = resolve(labelDir);
    let labelReal: string | null = null;
    try {
      labelReal = realpathSync(labelDir);
    } catch {
      labelReal = null;
    }
    if (targetPaths.has(labelResolved) || (labelReal !== null && targetPaths.has(labelReal))) {
      matchingIds.push(parsed.id);
    }
  }
  if (matchingIds.length > 0) {
    throw new Error(
      `Cannot proceed with destructive teardown: ${context}; project containers still exist (${matchingIds.length}). ` +
        `Stop the stack cleanly first so running services and config/ are not corrupted.`,
    );
  }
}

/**
 * Before running a project-scoped Compose mutation (`down --remove-orphans` or
 * `up -d --remove-orphans`), resolve the effective Compose project name via
 * `resolveComposeProjectName` and verify that EVERY container carrying
 * `com.docker.compose.project=<name>` belongs to THIS `installDir`.
 *
 * Fails closed when the project name cannot be resolved, Docker cannot be
 * queried, output is malformed, or any container has a missing or foreign
 * `working_dir` label (preventing two directories with the same basename from
 * removing each other's containers).
 */
export async function assertNoForeignProjectContainers(
  installDir: string,
  run: ExecFn,
  context: string,
): Promise<void> {
  const composeFile = join(installDir, "docker-compose.yml");
  if (!existsSync(composeFile)) return;

  const proj = await resolveComposeProjectName(installDir, run);
  if (!proj.ok) {
    throw new Error(
      `Cannot proceed with ${context}: could not verify Compose project ownership (${proj.error}).`,
    );
  }

  const targetPaths = new Set<string>([resolve(installDir)]);
  try {
    targetPaths.add(realpathSync(installDir));
  } catch {
    /* ignore */
  }

  const ps = await run(
    [
      "docker",
      "ps",
      "-a",
      "--no-trunc",
      "--filter",
      `label=com.docker.compose.project=${proj.name}`,
      "--format",
      '{"id":{{json .ID}},"dir":{{json (.Label "com.docker.compose.project.working_dir")}}}',
    ],
    { timeoutMs: 15_000 },
  );
  if (!ps.ok) {
    throw new Error(
      `Cannot proceed with ${context}: could not inspect containers for Compose project '${proj.name}' (${ps.stderr.trim() || `exit ${ps.code}`}).`,
    );
  }

  const foreignIds: string[] = [];
  for (const line of ps.stdout.split(/\r?\n/)) {
    if (line === "") continue;
    let parsed: { id?: unknown; dir?: unknown };
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(
        `Cannot proceed with ${context}: could not parse docker ps output while checking Compose project '${proj.name}'.`,
      );
    }
    if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string" || !parsed.id) {
      throw new Error(
        `Cannot proceed with ${context}: malformed docker ps record while checking Compose project '${proj.name}'.`,
      );
    }
    if (typeof parsed.dir !== "string" || !parsed.dir) {
      foreignIds.push(`${parsed.id.slice(0, 12)} (missing working_dir)`);
      continue;
    }
    const labelResolved = resolve(parsed.dir);
    let labelReal: string | null = null;
    try {
      labelReal = realpathSync(parsed.dir);
    } catch {
      labelReal = null;
    }
    if (!targetPaths.has(labelResolved) && (labelReal === null || !targetPaths.has(labelReal))) {
      foreignIds.push(`${parsed.id.slice(0, 12)} (${parsed.dir})`);
    }
  }

  if (foreignIds.length > 0) {
    throw new Error(
      `Cannot proceed with ${context}: Compose project '${proj.name}' contains container(s) owned by a different or unknown working directory (${foreignIds.join(", ")}). ` +
        `Set a distinct COMPOSE_PROJECT_NAME or resolve the project name collision before running this command.`,
    );
  }
}

/**
 * Stop the Compose stack for `installDir` and verify that no project containers
 * remain before destructive OCI cleanup or purge.
 *
 * - If `docker-compose.yml` exists: verifies no foreign containers share the
 *   Compose project name BEFORE running `docker compose down --remove-orphans`,
 *   checks `docker compose ps -a -q` on failure, and ALSO verifies zero remaining
 *   containers by working-directory label even after a successful `down` so
 *   surviving orphans are never missed.
 * - If `docker-compose.yml` is missing but install files exist: independently
 *   checks `docker ps -a -q --filter label=com.docker.compose.project.working_dir=<dir>`.
 */
export async function ensureStackStopped(
  installDir: string,
  opts: {
    execFn?: ExecFn;
    removeOrphans?: boolean;
    log?: (msg: string) => void;
    warn?: (msg: string) => void;
  } = {},
): Promise<void> {
  const run = opts.execFn ?? exec;
  const log = opts.log ?? console.log;
  const warn = opts.warn ?? console.warn;
  const composeFile = join(installDir, "docker-compose.yml");

  if (existsSync(composeFile)) {
    await assertNoForeignProjectContainers(installDir, run, "destructive teardown");
    log("Stopping and removing existing containers...");
    const downArgs = ["docker", "compose", "-f", composeFile, "down"];
    if (opts.removeOrphans !== false) downArgs.push("--remove-orphans");
    const down = await run(downArgs, { timeoutMs: 120_000 });
    if (!down.ok) {
      warn(`docker compose down returned an error: ${down.stderr}`);
      const ps = await run(
        ["docker", "compose", "-f", composeFile, "ps", "-a", "-q"],
        { timeoutMs: 15_000 },
      );
      if (!ps.ok || ps.stdout.trim() !== "") {
        const detail = down.stderr.trim() || "docker compose down failed";
        const psDetail = ps.ok
          ? `containers still exist (${ps.stdout.trim().split(/\s+/).length})`
          : `could not verify containers stopped (${ps.stderr.trim() || `exit ${ps.code}`})`;
        throw new Error(
          `Cannot proceed with destructive teardown: ${detail}; ${psDetail}. ` +
            `Stop the stack cleanly first so running services and config/ are not corrupted.`,
        );
      }
    }
    // Always verify via working-directory label that no orphan project containers
    // remain, even when `docker compose down` exited 0.
    await assertNoWorkingDirContainers(
      installDir,
      run,
      down.ok ? "orphan containers remain after docker compose down" : (down.stderr.trim() || "docker compose down failed"),
    );
    return;
  }

  const hasFootprint = PURGE_ENTRIES.some((entry) =>
    pathExistsNoFollow(join(installDir, entry)),
  );
  if (!hasFootprint) {
    return;
  }

  await assertNoWorkingDirContainers(
    installDir,
    run,
    "docker-compose.yml is missing",
  );
}

export function validateInstallFlags(opts: {
  fresh?: boolean;
  resume?: boolean;
  yes?: boolean;
}): string | null {
  if (opts.fresh && opts.resume) {
    return "--fresh and --resume cannot be combined. Use '--fresh' for a clean wipe or '--resume' to continue an existing install.";
  }
  if (opts.yes && !opts.resume) {
    return "--yes requires --resume. Use 'arrstack install --resume --yes' to finish an existing install.";
  }
  return null;
}

export interface FreshResetResult {
  ociCleanup: OciCleanupResult;
  removed: string[];
  preserved: string[];
  preservedReasons: PreservedEntry[];
  partial: boolean;
  ownerIdPreserved: boolean;
}

export type FreshPartialPurgeDisposition =
  | { action: "continue" }
  | { action: "warn_caddy_only"; paths: string[]; caddyDir: string }
  | { action: "abort"; message: string };

/**
 * Decide whether `arrstack install --fresh` should continue or abort after a
 * partial purge. Root-owned Caddy autosave leftovers under `config/caddy/caddy/`
 * are benign (Caddy rewrites `autosave.json` on startup) and emit a warning;
 * mount boundaries, preserved `oci_owner_id`, or any leftover outside
 * `config/caddy/caddy/` abort before launching the wizard.
 */
export function classifyFreshPartialPurge(
  result: Pick<FreshResetResult, "partial" | "preserved" | "preservedReasons" | "ownerIdPreserved">,
  installDir: string,
): FreshPartialPurgeDisposition {
  if (!result.partial) return { action: "continue" };

  const absInstallDir = resolve(installDir);
  const caddyAutosaveDir = join(absInstallDir, "config", "caddy", "caddy");

  const isCaddyAutosavePermission = (entry: PreservedEntry): boolean =>
    entry.reason === "permission" &&
    (entry.path === caddyAutosaveDir || entry.path.startsWith(caddyAutosaveDir + sep));

  if (
    !result.ownerIdPreserved &&
    result.preservedReasons.length > 0 &&
    result.preservedReasons.every(isCaddyAutosavePermission)
  ) {
    return {
      action: "warn_caddy_only",
      paths: result.preservedReasons.map((e) => e.path),
      caddyDir: caddyAutosaveDir,
    };
  }

  const details =
    result.preserved.length > 0
      ? result.preserved.join(", ")
      : "one or more previous install files";
  const hasMount = result.preservedReasons.some((e) => e.reason === "mount_boundary");
  const quotedInstallDir = shellQuote(absInstallDir);
  const quotedConfigDir = shellQuote(join(absInstallDir, "config"));
  const installCmd = `arrstack install --install-dir ${quotedInstallDir}`;
  const hint = result.ownerIdPreserved
    ? `Bazarr+ OCI cleanup was incomplete (oci_owner_id preserved). Clean up remaining OCI resources, remove ${quotedConfigDir}, then run: ${installCmd}`
    : hasMount
      ? `A mount boundary prevented a clean purge. Unmount external mounts under ${quotedInstallDir}, remove leftover config directories, then run: ${installCmd}`
      : `Leftover files prevented a clean purge. Remove them manually (for example: sudo rm -rf --one-file-system -- ${quotedConfigDir}) before running: ${installCmd}`;
  return {
    action: "abort",
    message: `Fresh install aborted after partial purge (${details}). ${hint}`,
  };
}

/**
 * Shared destructive teardown for `arrstack install --fresh`:
 * 1. Validates that the OCI owner path chain contains no symlinks or unsafe
 *    non-directory/non-file entries BEFORE deleting anything.
 * 2. Stops the Compose stack and confirms zero project containers remain.
 * 3. Cleans up Bazarr+ managed OCI containers/networks/cache volumes while
 *    `oci_owner_id` is still present.
 * 4. Purges installer-owned files (preserving a real `oci_owner_id` file in
 *    place if OCI cleanup was incomplete, and warning without aborting on
 *    unrelated EACCES leftovers such as Caddy's root-owned config/caddy/caddy).
 */
export async function resetInstallDirForFresh(
  installDir: string,
  opts: { execFn?: ExecFn; log?: (msg: string) => void; warn?: (msg: string) => void } = {},
): Promise<FreshResetResult> {
  const run = opts.execFn ?? exec;
  const log = opts.log ?? console.log;
  const warn = opts.warn ?? console.warn;

  // Validate installDir BEFORE pinning or mutating anything so an invalid
  // install directory (e.g. containing ':' or '$') never purges existing
  // configs only to be rejected by runInstall afterwards.
  const installDirErr = validateInstallDirPath(installDir);
  if (installDirErr) {
    throw new Error(`Cannot continue fresh install: ${installDirErr}`);
  }

  // Pin the intended install root BEFORE preflight, Docker teardown, and OCI
  // cleanup so a concurrent root replacement during teardown cannot redirect
  // OCI cleanup or purge onto another directory. Never enter destructive
  // cleanup without a retained root descriptor.
  const pinResult = pinInstallRoot(installDir);
  if (pinResult.status === "missing") {
    return {
      ociCleanup: {
        ownerId: null,
        removedContainers: [],
        removedNetworks: [],
        removedVolumes: [],
        skippedForeignContainers: [],
        skippedForeignNetworks: [],
        skippedForeignVolumes: [],
        incomplete: false,
        errors: [],
      },
      removed: [],
      preserved: [],
      preservedReasons: [],
      partial: false,
      ownerIdPreserved: false,
    };
  }
  if (pinResult.status === "unpinnable") {
    throw new Error(
      `Cannot continue fresh install: could not safely pin install directory ${installDir}.`,
    );
  }
  const pinnedRoot = pinResult.root;

  try {
    // Refuse destructive purge if existing state.json cannot be safely verified
    // OR if configured media paths fall inside any recursive purge target (such
    // as config/ or caddy/). Only genuinely absent state.json proceeds unguarded.
    const mediaInspect = inspectMediaPathsFromPinnedState(installDir, pinnedRoot);
    if (mediaInspect.status === "unverifiable") {
      throw new Error(
        `Cannot continue fresh install: ${mediaInspect.error}. ` +
          `Media paths cannot be verified safe from purge. Stop containers (docker compose down), ` +
          `back up config/ externally, verify your media directory is outside config/ and caddy/, ` +
          `move state.json out of ${installDir} to a backup folder, and re-run 'arrstack install --fresh' ` +
          `(see docs/troubleshooting/reinstall-recovery.md).`,
      );
    }
    if (mediaInspect.status === "ok") {
      const mediaConflict = findMediaPurgeConflict(installDir, mediaInspect.paths);
      if (mediaConflict) {
        throw new Error(`Cannot continue fresh install: ${mediaConflict}`);
      }
    }

    const mountConflict = findMountedPurgeConflict(installDir);
    if (mountConflict) {
      throw new Error(`Cannot continue fresh install: ${mountConflict}`);
    }

    // Preflight the OCI owner path chain BEFORE stopping containers or deleting
    // state.json / admin.txt so symlinked config/bazarr or non-regular oci_owner_id
    // aborts cleanly with zero data loss and zero Docker mutations.
    const ownerPathCheck = validateBazarrOciOwnerPath(installDir, { rootFd: pinnedRoot.fd });
    if (ownerPathCheck.status === "unsafe") {
      throw new Error(
        `Cannot continue fresh install: ${ownerPathCheck.error}. ` +
          `Remove or relocate it manually before running 'arrstack install --fresh'.`,
      );
    }

    await ensureStackStopped(installDir, {
      execFn: run,
      removeOrphans: true,
      log,
      warn,
    });

    assertInstallRootUnchanged(pinnedRoot, installDir);

    const ociCleanup = await cleanupBazarrManagedOci(installDir, {
      execFn: run,
      removeVolumes: true,
      log,
      rootFd: pinnedRoot.fd,
    });
    if (ociCleanup.incomplete) {
      const filter = ociCleanup.ownerId
        ? `--filter label=bazarr-plus.managed=true --filter label=bazarr-plus.owner=${ociCleanup.ownerId}`
        : "--filter label=bazarr-plus.managed=true";
      warn(
        `Warning: Bazarr+ managed OCI cleanup was incomplete. Inspect leftover resources with: docker ps -a ${filter} (and docker volume ls ${filter})`,
      );
    }

    assertInstallRootUnchanged(pinnedRoot, installDir);

    // Re-evaluate post-shutdown so an oci_owner_id created by Bazarr+ right
    // before shutdown completed is still preserved if OCI cleanup was incomplete.
    const postOwnerCheck = validateBazarrOciOwnerPath(installDir, { rootFd: pinnedRoot.fd });
    if (postOwnerCheck.status === "unsafe") {
      throw new Error(
        `Cannot continue fresh install: ${postOwnerCheck.error}. ` +
          `Remove or relocate it manually before running 'arrstack install --fresh'.`,
      );
    }
    const preserveOwner =
      ociCleanup.incomplete &&
      (postOwnerCheck.status === "ok" || postOwnerCheck.status === "unreadable");
    const purgeRes = await purgeInstallDirDetailed(installDir, {
      preserveOciOwnerId: preserveOwner,
      pinnedRoot,
    });
    for (const path of purgeRes.removed) {
      log(`Removed: ${path}`);
    }
    for (const path of purgeRes.preserved) {
      warn(`Preserved (partial purge): ${path}`);
    }

    const ownerPath = ociOwnerIdPath(installDir);
    const absOwnerPath = resolve(ownerPath);
    const ownerIdPreserved = preserveOwner && hasPinnedOciOwnerId(pinnedRoot);
    if (ownerIdPreserved && !purgeRes.preserved.includes(absOwnerPath)) {
      warn(`Preserved ${ownerPath} so remaining OCI resources can be cleaned up.`);
    }

    return {
      ociCleanup,
      removed: purgeRes.removed,
      preserved: purgeRes.preserved,
      preservedReasons: purgeRes.preservedReasons,
      partial: purgeRes.partial,
      ownerIdPreserved,
    };
  } finally {
    pinnedRoot.close();
  }
}
