import { mkdirSync, chownSync } from "fs";
import { join } from "path";

const PRIMARY_DIRS = [
  "torrents/tv", "torrents/movies", "torrents/music", "torrents/books", "torrents/sports",
  "media/tv", "media/movies", "media/music", "media/sports",
];

// Installer-managed subdirectories derived from storage_root (including parent
// dirs and Tdarr's transcode_cache mount) checked by the purge-conflict guard
// so symlinks inside storage_root cannot point into purge targets.
export const PRIMARY_STORAGE_SUBDIRS = [
  "torrents",
  "torrents/tv",
  "torrents/movies",
  "torrents/music",
  "torrents/books",
  "torrents/sports",
  "media",
  "media/tv",
  "media/movies",
  "media/music",
  "media/sports",
  "transcode_cache",
] as const;

// Subdirs created inside each extra (additional drive) path so Sonarr/Radarr/
// Sportarr root folders and Jellyfin library paths like /data/extra-0/tv
// resolve to real directories.
export const EXTRA_STORAGE_SUBDIRS = ["tv", "movies", "sports"] as const;
const EXTRA_DIRS = EXTRA_STORAGE_SUBDIRS;

function mkOrThrow(full: string, root: string): void {
  try {
    mkdirSync(full, { recursive: true });
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "EACCES" || e.code === "EPERM") {
      throw new Error(
        `Cannot create ${full}: permission denied. ` +
        `Pick a path your user can write to (e.g. under $HOME), ` +
        `or run the installer with sudo if you want ${root}.`
      );
    }
    throw err;
  }
}

export function createStorageLayout(
  root: string,
  uid: number,
  gid: number,
  extraPaths: string[] = [],
): void {
  for (const dir of PRIMARY_DIRS) {
    const full = join(root, dir);
    mkOrThrow(full, root);
    try { chownSync(full, uid, gid); } catch { /* non-root, skip chown */ }
  }

  for (const extra of extraPaths) {
    for (const sub of EXTRA_DIRS) {
      const full = join(extra, sub);
      mkOrThrow(full, extra);
      try { chownSync(full, uid, gid); } catch { /* non-root, skip chown */ }
    }
  }
}
