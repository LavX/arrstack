import { join } from "node:path";
import { StateSchema, type State } from "./schema.js";
import { shellQuote } from "../lib/shell.js";
import {
  atomicWriteFileExclusive,
  readRegularFileNoFollow,
  UnsafePathError,
} from "../lib/fs.js";

const STATE_FILE = "state.json";

export function readState(installDir: string): State | null {
  const statePath = join(installDir, STATE_FILE);
  const raw = readRegularFileNoFollow(installDir, statePath);
  if (raw === null) {
    return null;
  }
  const data = JSON.parse(raw);
  return StateSchema.parse(data);
}

export function formatStateReadError(
  err: any,
  statePath: string,
  installDir: string,
): Error {
  if (err instanceof UnsafePathError) {
    return new Error(
      `Refusing unsafe path ${statePath}: ${err.message}.\n` +
        `Remove the symlink or special file manually before running arrstack.`,
    );
  }
  const code = err?.code;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Cannot read ${statePath} (permission denied). The existing file was left untouched on disk.\n` +
        `Fix ownership and re-run as your normal user (not sudo):\n` +
        `  sudo chown $(id -u):$(id -g) ${shellQuote(statePath)}`,
    );
  }
  const detail = err?.message ?? String(err);
  return new Error(
    `Cannot load ${statePath} (${detail}). ` +
      `The existing file was left untouched on disk. ` +
      `Back it up and reconfigure without losing service data: ` +
      `mv ${shellQuote(statePath)} ${shellQuote(`${statePath}.bak`)} && arrstack install --install-dir ${shellQuote(installDir)} ` +
      `(note: --fresh deletes config/ and all service databases).`,
  );
}

export function parseStateOrExplain(
  raw: string,
  statePath: string,
  installDir: string,
): State {
  try {
    const data = JSON.parse(raw);
    return StateSchema.parse(data);
  } catch (err: any) {
    throw formatStateReadError(err, statePath, installDir);
  }
}

// Guarded entry-point loader: preserves a corrupt or unreadable state.json on
// disk untouched and throws an actionable recovery error instead of a raw
// SyntaxError/ZodError stack trace.
export function readStateOrExplain(installDir: string): State | null {
  const statePath = join(installDir, STATE_FILE);
  try {
    return readState(installDir);
  } catch (err: any) {
    throw formatStateReadError(err, statePath, installDir);
  }
}

/**
 * True when admin.txt exists as an unreadable or unsafe (symlink/special) file.
 * This happens when a prior `sudo arrstack install` left it owned by root and
 * a later non-sudo run hits EACCES, or when admin.txt was replaced by a symlink.
 * A genuinely absent file returns false (normal fresh install).
 */
export function adminTxtUnreadable(installDir: string): boolean {
  const p = join(installDir, "admin.txt");
  try {
    readRegularFileNoFollow(installDir, p);
    return false;
  } catch {
    return true;
  }
}

// The actionable message to print when admin.txt can't be read or is unsafe
// (symlink/special file), or null when it's fine to proceed. Kept here (not in
// cli.ts, which self-executes on import) so the guard's decision is unit-testable.
export function adminTxtGuardMessage(installDir: string): string | null {
  const p = join(installDir, "admin.txt");
  try {
    readRegularFileNoFollow(installDir, p);
    return null;
  } catch (err: any) {
    if (err instanceof UnsafePathError) {
      return (
        `Refusing unsafe path ${p}: ${err.message}.\n` +
        `Remove the symlink or special file manually before running arrstack.`
      );
    }
    return (
      `Cannot read ${p}. It looks like a previous 'sudo arrstack install' left it owned by root.\n` +
      `Fix ownership and re-run as your normal user (not sudo):\n` +
      `  sudo chown $(id -u):$(id -g) ${shellQuote(p)}`
    );
  }
}

export interface AdminCredentials {
  username: string;
  password: string;
}

/**
 * Read the credentials the installer wrote at install time without following
 * symlinks. Returns null when admin.txt is absent, unreadable, or incomplete;
 * propagates UnsafePathError if admin.txt (or an ancestor) is a symlink or
 * non-regular file so callers never silently rotate or overwrite through it.
 */
export function readAdminCredentials(installDir: string): AdminCredentials | null {
  const p = join(installDir, "admin.txt");
  try {
    const text = readRegularFileNoFollow(installDir, p);
    if (text === null) return null;
    const rawUsernameLine = text.match(/^username:([^\r\n]*)$/m)?.[1];
    const rawPasswordLine = text.match(/^password:([^\r\n]*)$/m)?.[1];
    // Preserve intentional leading/trailing spaces in both username (legacy
    // installs) and password verbatim; strip only the single separator space
    // emitted by writeAdminCredentials.
    const username = rawUsernameLine?.startsWith(" ")
      ? rawUsernameLine.slice(1)
      : rawUsernameLine;
    const password = rawPasswordLine?.startsWith(" ")
      ? rawPasswordLine.slice(1)
      : rawPasswordLine;
    if (!username || !password) return null;
    return { username, password };
  } catch (err) {
    if (err instanceof UnsafePathError) throw err;
    return null;
  }
}

/**
 * Reconcile an `admin.txt` username against a persisted `state.json` username.
 * Preserves intentional leading/trailing spaces on legacy usernames (when they
 * already match `state.json`) and genuine interrupted renames, while forgiving
 * stray edge whitespace or tabs introduced by hand-editing `admin.txt` when
 * the trimmed value matches `state.json`.
 */
export function reconcileAdminUsername(
  credsUsername: string,
  stateUsername?: string,
): string {
  if (
    stateUsername !== undefined &&
    credsUsername !== stateUsername &&
    credsUsername.trim() === stateUsername
  ) {
    return stateUsername;
  }
  return credsUsername;
}

/**
 * Atomically write admin.txt (mode 0600) pinned to `installDir` without
 * following symlinks, tightening permissions even when replacing an existing file.
 */
export function writeAdminCredentials(
  installDir: string,
  username: string,
  password: string,
  generatedAt: string = new Date().toISOString(),
  ownership?: { uid?: number; gid?: number },
): void {
  const lines = [
    `username: ${username}`,
    `password: ${password}`,
    `generated: ${generatedAt}`,
    "",
  ].join("\n");
  atomicWriteFileExclusive(join(installDir, "admin.txt"), lines, {
    mode: 0o600,
    rootDir: installDir,
    uid: ownership?.uid,
    gid: ownership?.gid,
  });
}

export function writeState(installDir: string, state: State): void {
  const statePath = join(installDir, STATE_FILE);
  atomicWriteFileExclusive(statePath, JSON.stringify(state, null, 2), {
    mode: 0o600,
    rootDir: installDir,
    uid: state.puid,
    gid: state.pgid,
  });
}
