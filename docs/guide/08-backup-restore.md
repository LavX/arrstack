# 08. Backup and restore

Your media library is irreplaceable to you. Your configs took an hour of tuning to get right. This page tells you exactly what to back up (and what not to waste space on), how to restore to a fresh box, and what `--fresh` versus `--resume` actually do to your data.

## TL;DR

```bash
# Backup: state + configs (root-owned 0600 temp file -> verify -> atomic rename;
# uses sudo so root-owned Caddy config files under config/caddy/caddy/ are readable
# and credentials are never world-readable)
(
  set -euo pipefail
  ARCHIVE="$(pwd)/arrstack-configs-$(date +%F).tar.gz"
  TMP=$(sudo mktemp "${ARCHIVE}.tmp.XXXXXX")
  trap 'if [[ -n "${TMP:-}" ]]; then sudo rm -f "$TMP"; fi' EXIT
  sudo sh -c 'umask 077 && exec tar -czf "$1" -C "$2" arrstack/state.json arrstack/admin.txt arrstack/config' _ "$TMP" "$HOME"
  sudo tar -tzf "$TMP" >/dev/null
  sudo mv -f "$TMP" "$ARCHIVE"
  TMP=""
)

# Media: rsync to a separate disk, nightly (verify backup mount, source mount identity,
# per-library source files, and a --max-delete cap BEFORE deleting anything)
(
  set -euo pipefail
  trap 'echo "Media backup aborted at line $LINENO" >&2' ERR
  # Set SRC to your storage_root/media path and MEDIA_MOUNT to its mountpoint.
  # Set SRC="$HOME/arrstack/data/media" and MEDIA_MOUNT="" only if media lives on the root filesystem.
  SRC="/mnt/media"
  MEDIA_MOUNT="/mnt/media"
  # List any separate per-library mounts here (for example: EXTRA_MEDIA_MOUNTS=(/mnt/media/movies /mnt/media/tv)).
  EXTRA_MEDIA_MOUNTS=()
  DST="/mnt/backup/media"
  mountpoint -q /mnt/backup
  if [[ -n "$MEDIA_MOUNT" ]]; then
    mountpoint -q "$MEDIA_MOUNT" || { echo "Refusing rsync --delete: $MEDIA_MOUNT is not mounted (set MEDIA_MOUNT to your media mountpoint, or '' only if media lives on the root filesystem)" >&2; exit 1; }
    [[ "$(findmnt -no TARGET -T "$SRC")" == "$MEDIA_MOUNT" ]] || { echo "Refusing rsync --delete: $SRC is not on mountpoint $MEDIA_MOUNT" >&2; exit 1; }
  fi
  for extra_mnt in "${EXTRA_MEDIA_MOUNTS[@]}"; do
    mountpoint -q "$extra_mnt" || { echo "Refusing rsync --delete: library mount $extra_mnt is not mounted" >&2; exit 1; }
  done
  if [[ -e "$DST" ]]; then
    [[ -d "$DST" && -r "$DST" && -x "$DST" ]] || { echo "Refusing rsync --delete: backup destination $DST is not readable" >&2; exit 1; }
  fi
  SRC_FILE=$(find "$SRC" \( -type d ! -readable -prune \) -o -type f -print -quit)
  [[ -n "$SRC_FILE" ]] || { echo "Refusing rsync --delete: no files found under $SRC" >&2; exit 1; }
  shopt -s dotglob nullglob
  for dst_sub in "$DST"/*/; do
    [[ -d "$dst_sub" ]] || continue
    sub=$(basename "$dst_sub")
    DST_FILE=$(find "$dst_sub" -type f -print -quit)
    if [[ -n "$DST_FILE" ]]; then
      [[ -d "$SRC/$sub" ]] || { echo "Refusing rsync --delete: $SRC/$sub is missing (unmounted? If intentionally retired, remove $dst_sub from the backup first)" >&2; exit 1; }
      SUB_FILE=$(find "$SRC/$sub" \( -type d ! -readable -prune \) -o -type f -print -quit)
      [[ -n "$SUB_FILE" ]] || { echo "Refusing rsync --delete: $SRC/$sub has no files (unmounted? If intentionally retired, remove $dst_sub from the backup first)" >&2; exit 1; }
    fi
  done
  rsync -aAX --delete --max-delete=50 "$SRC/" "$DST/"
)

# Restore on a NEW box (same user/UID; if UID or username differs, see "New host, lift and shift" below;
# for the same host, see "Same host, rebuild from backup" below; requires an arrstack release with `validate-state`)
(
  set -euo pipefail
  trap 'echo "Restore aborted at line $LINENO" >&2' ERR
  ARCHIVE="arrstack-configs-YYYY-MM-DD.tar.gz"
  HELP=$(arrstack --help 2>/dev/null || true)
  [[ "$HELP" == *validate-state* ]] || curl -fsSL https://lavx.github.io/arrstack/install.sh | bash -s -- --version
  HELP=$(arrstack --help 2>/dev/null || true)
  [[ "$HELP" == *validate-state* ]] || { echo "arrstack on PATH is too old (missing validate-state); upgrade it first." >&2; exit 1; }
  for existing in docker-compose.yml state.json admin.txt config .env Caddyfile FIRST-RUN.md; do
    if [[ -e "$HOME/arrstack/$existing" || -L "$HOME/arrstack/$existing" ]]; then
      echo "Refusing restore: $HOME/arrstack/$existing already exists; use 'Same host, rebuild from backup'." >&2
      exit 1
    fi
  done
  sudo tar -tzf "$ARCHIVE" arrstack/state.json arrstack/admin.txt arrstack/config >/dev/null
  sudo tar -xOzf "$ARCHIVE" arrstack/state.json | arrstack validate-state - >/dev/null
  ADMIN_TXT=$(sudo tar -xOzf "$ARCHIVE" arrstack/admin.txt)
  printf '%s\n' "$ADMIN_TXT" | grep -Eq '^username:[[:space:]]*[^[:space:]]'
  printf '%s\n' "$ADMIN_TXT" | grep -Eq '^password:[[:space:]]*[^[:space:]]'
  mkdir -p "$HOME/arrstack"
  sudo tar -xzf "$ARCHIVE" -C "$HOME"
  STORAGE_ROOT=$(jq -er '.storage_root | select(type == "string" and length > 0)' < ~/arrstack/state.json)
  mkdir -p "$STORAGE_ROOT/media"
  rsync -aAX /mnt/backup/media/ "$STORAGE_ROOT/media/"
  test -d "$STORAGE_ROOT"
  test -d "$STORAGE_ROOT/media"
  MEDIA_FILE=$(find "$STORAGE_ROOT/media" \( -type d ! -readable -prune \) -o -type f -print -quit)
  [[ -n "$MEDIA_FILE" ]] || {
    echo "Refusing restore: no files found under $STORAGE_ROOT/media (if intentionally empty, touch $STORAGE_ROOT/media/.arrstack-media first)" >&2
    exit 1
  }
  EXTRA_PATHS=$(jq -r '.extra_paths[]?' < ~/arrstack/state.json)
  while IFS= read -r extra; do
    [[ -z "$extra" ]] && continue
    test -d "$extra"
    EXTRA_FILE=$(find "$extra" \( -type d ! -readable -prune \) -o -type f -print -quit)
    [[ -n "$EXTRA_FILE" ]] || {
      echo "Refusing restore: no files found under extra_path $extra (if intentionally empty, touch $extra/.arrstack-media first)" >&2
      exit 1
    }
  done <<< "$EXTRA_PATHS"
  arrstack install --resume --yes    # recreate compose/containers over restored state + config + media
)
```

## What to back up

Tiered by importance. Do the first tier always, the second if you value your time, the third only if disk is cheap.

### Tier 1: critical, small, irreplaceable config

| Path                              | Size     | Why |
|-----------------------------------|----------|-----|
| `~/arrstack/state.json`           | <10 KB   | Every wizard choice, port map, seeds |
| `~/arrstack/admin.txt`            | <1 KB    | Your admin password |
| `~/arrstack/config/`              | 100 MB to 2 GB | Sonarr/Radarr/Prowlarr SQLite DBs, Bazarr+ config, Jellyfin user prefs |
| `~/arrstack/FIRST-RUN.md`         | <10 KB   | Your URL list, nice to have |

Back these up daily if you can. They fit in a pocket-sized tarball.

### Tier 2: big, replaceable in theory, painful in practice

| Path                              | Size     | Why |
|-----------------------------------|----------|-----|
| `~/arrstack/data/media/`          | anywhere from 500 GB to 50 TB | Your movies, shows, music |

Theoretically replaceable because arrstack can re-download everything if you still have the request history. In practice, that means days of seeding, indexers that may no longer stock what you had, and bandwidth costs. Treat it as primary data.

### Tier 3: skippable

| Path                              | Size     | Why skippable |
|-----------------------------------|----------|---------------|
| `~/arrstack/data/torrents/`       | varies   | Reseedable, Radarr/Sonarr can re-grab |
| `~/arrstack/config/jellyfin/cache/` | GBs    | Thumbnail cache, regenerates |
| `~/arrstack/config/jellyfin/metadata/` | GBs  | Regenerates on library scan |
| `~/arrstack/config/jellyfin/transcodes/` | GBs | Temp transcode files |
| Docker images (`docker images`)   | 5-10 GB  | `arrstack update` pulls them back |

## Backup command recipes

### Nightly config snapshot

Replace `your-user` with the Linux user that owns `~/arrstack`, and run this script as `root` from root cron or a root system systemd timer (not `systemctl --user`) so root-owned Caddy config files under `config/caddy/caddy/` (such as `autosave.json`) are readable unattended. Note that Caddy's ACME/local CA certificates live in the container's `/data` volume and regenerate on restore unless you back up that Docker volume separately.

```bash
#!/bin/bash
set -euo pipefail
umask 077

# Explicit user home: under root cron or a system systemd timer, $HOME is /root.
SRC_HOME=/home/your-user
DEST=/mnt/backup/arrstack-configs
ARCHIVE="$DEST/arrstack-configs-$(date +%F).tar.gz"

for f in state.json admin.txt; do
  [[ -f "$SRC_HOME/arrstack/$f" && ! -L "$SRC_HOME/arrstack/$f" ]] || {
    echo "Refusing backup: $SRC_HOME/arrstack/$f is missing or a symlink" >&2
    exit 1
  }
done
[[ -d "$SRC_HOME/arrstack/config" && ! -L "$SRC_HOME/arrstack/config" ]] || {
  echo "Refusing backup: $SRC_HOME/arrstack/config is missing or a symlink" >&2
  exit 1
}
mountpoint -q /mnt/backup || { echo "Refusing backup: /mnt/backup is not mounted" >&2; exit 1; }
mkdir -p "$DEST"
chmod 700 "$DEST"

MEMBERS=(arrstack/state.json arrstack/admin.txt arrstack/config)
if [[ -f "$SRC_HOME/arrstack/FIRST-RUN.md" && ! -L "$SRC_HOME/arrstack/FIRST-RUN.md" ]]; then
  MEMBERS+=(arrstack/FIRST-RUN.md)
fi

TMP=$(mktemp "${ARCHIVE}.tmp.XXXXXX")
trap 'if [[ -n "${TMP:-}" ]]; then rm -f "$TMP"; fi' EXIT

tar_rc=0
tar -czf "$TMP" \
  --exclude='arrstack/config/jellyfin/cache' \
  --exclude='arrstack/config/jellyfin/metadata' \
  --exclude='arrstack/config/jellyfin/transcodes' \
  -C "$SRC_HOME" \
  "${MEMBERS[@]}" || tar_rc=$?
if [[ "$tar_rc" -eq 1 ]]; then
  echo "Warning: files changed while archiving (live DBs); use the stopped-stack snapshot for guaranteed SQLite consistency." >&2
elif [[ "$tar_rc" -ne 0 ]]; then
  exit "$tar_rc"
fi

tar -tzf "$TMP" >/dev/null
mv -f "$TMP" "$ARCHIVE"
TMP=""

# Keep last 14 (only runs after tar and archive verification succeed)
ls -1t "$DEST"/arrstack-configs-*.tar.gz | tail -n +15 | xargs -r rm --
```

### Nightly media mirror

Always verify the backup mount, every separate source mount, and per-library file presence (plus an `rsync --max-delete` cap) before running `rsync --delete`, so an unmounted source drive or subdirectory can never wipe the backup:

```bash
(
  set -euo pipefail
  trap 'echo "Media mirror aborted at line $LINENO" >&2' ERR
  # Set SRC to your storage_root/media path and MEDIA_MOUNT to its mountpoint.
  # Set SRC="$HOME/arrstack/data/media" and MEDIA_MOUNT="" only if media lives on the root filesystem.
  SRC="/mnt/media"
  MEDIA_MOUNT="/mnt/media"
  # List any separate per-library mounts here (for example: EXTRA_MEDIA_MOUNTS=(/mnt/media/movies /mnt/media/tv)).
  EXTRA_MEDIA_MOUNTS=()
  DST="/mnt/backup/media"

  # Verify destination mount, source mount identity, and readability before allowing deletions
  mountpoint -q /mnt/backup
  if [[ -n "$MEDIA_MOUNT" ]]; then
    mountpoint -q "$MEDIA_MOUNT" || {
      echo "Refusing rsync --delete: $MEDIA_MOUNT is not mounted (set MEDIA_MOUNT to your media mountpoint, or '' only if media lives on the root filesystem)" >&2
      exit 1
    }
    [[ "$(findmnt -no TARGET -T "$SRC")" == "$MEDIA_MOUNT" ]] || {
      echo "Refusing rsync --delete: $SRC is not on mountpoint $MEDIA_MOUNT" >&2
      exit 1
    }
  fi
  for extra_mnt in "${EXTRA_MEDIA_MOUNTS[@]}"; do
    mountpoint -q "$extra_mnt" || {
      echo "Refusing rsync --delete: library mount $extra_mnt is not mounted" >&2
      exit 1
    }
  done
  if [[ -e "$DST" ]]; then
    [[ -d "$DST" && -r "$DST" && -x "$DST" ]] || {
      echo "Refusing rsync --delete: backup destination $DST is not readable" >&2
      exit 1
    }
  fi
  test -d "$SRC"
  SRC_FILE=$(find "$SRC" \( -type d ! -readable -prune \) -o -type f -print -quit)
  [[ -n "$SRC_FILE" ]] || {
    echo "Refusing rsync --delete: no files found under $SRC (unmounted source drive?)" >&2
    exit 1
  }

  # Verify every backed-up library directory in DST (including hidden folders via dotglob) still
  # exists and has files in SRC before allowing deletions; fail closed if DST cannot be inspected
  shopt -s dotglob nullglob
  for dst_sub in "$DST"/*/; do
    [[ -d "$dst_sub" ]] || continue
    sub=$(basename "$dst_sub")
    DST_FILE=$(find "$dst_sub" -type f -print -quit)
    if [[ -n "$DST_FILE" ]]; then
      [[ -d "$SRC/$sub" ]] || {
        echo "Refusing rsync --delete: $SRC/$sub is missing (unmounted library mount? If intentionally retired, remove $dst_sub from the backup first)" >&2
        exit 1
      }
      SUB_FILE=$(find "$SRC/$sub" \( -type d ! -readable -prune \) -o -type f -print -quit)
      [[ -n "$SUB_FILE" ]] || {
        echo "Refusing rsync --delete: $SRC/$sub has no files (unmounted library mount? If intentionally retired, remove $dst_sub from the backup first)" >&2
        exit 1
      }
    fi
  done

  mkdir -p "$DST"
  # --max-delete caps blast radius if an unexpected mass removal occurs (tune to your workflow)
  rsync -aAXH --info=progress2 --delete --max-delete=50 "$SRC/" "$DST/"
)
```

`-H` preserves hardlinks. Drop it if your backup target is a different filesystem type that does not support them (for example, SMB). If you intentionally retire a library folder, remove its directory from `/mnt/backup/media/` manually before the next nightly run. If `rsync` exits `25` after an intentional large cleanup or season upgrade (>50 deletions), preview the pending deletions with `rsync -aAXHn --delete "$SRC/" "$DST/"` and then run once with a higher `--max-delete` cap.

### Off-site: rclone to an encrypted S3-compatible bucket

Config archives contain credentials (`admin.txt`, service API keys, DNS tokens, and VPN private keys), so always send off-site backups through an `rclone` `crypt` remote rather than a plaintext bucket:

```bash
# One-time: configure an underlying S3/B2 remote named "b2", then add a "crypt"
# remote named "b2crypt" wrapping "b2:arrstack-backups" (enable bucket object
# versioning on the provider side for extra protection against accidental deletion).
rclone config
```

Store the `crypt` remote's password and salt (or an encrypted copy of `~/.config/rclone/rclone.conf`) in an off-host password manager immediately after setup. None of the config archives include `rclone.conf`, so losing the host without those crypt keys leaves every `b2crypt:` backup permanently undecryptable. After your first upload, test recovery once from another machine (`rclone ls b2crypt:configs` and `rclone copy` of one archive to verify you can decrypt and extract it).

```bash
# Daily: verify mounts, source files, and per-library presence BEFORE uploading off-site.
# Config archives use `rclone copy` (archival; never deletes older off-site backups even if local retention changes).
# Media sync checks MEDIA_MOUNT (tied to MEDIA_DIR), any EXTRA_MEDIA_MOUNTS, per-library presence, and --max-delete 50.
(
  set -euo pipefail
  trap 'echo "Off-site backup aborted at line $LINENO" >&2' ERR
  mountpoint -q /mnt/backup
  CFG_DIR=/mnt/backup/arrstack-configs
  # Set MEDIA_DIR to your storage_root/media path and MEDIA_MOUNT to its mountpoint.
  # Set MEDIA_DIR="$HOME/arrstack/data/media" and MEDIA_MOUNT="" only if media lives on the root filesystem.
  MEDIA_DIR=/mnt/media
  MEDIA_MOUNT=/mnt/media
  # List any separate per-library mounts here (for example: EXTRA_MEDIA_MOUNTS=(/mnt/media/movies /mnt/media/tv)).
  EXTRA_MEDIA_MOUNTS=()

  if [[ -n "$MEDIA_MOUNT" ]]; then
    mountpoint -q "$MEDIA_MOUNT" || {
      echo "Refusing off-site media sync: $MEDIA_MOUNT is not mounted (set MEDIA_MOUNT to your media mountpoint, or '' only if media lives on the root filesystem)" >&2
      exit 1
    }
    [[ "$(findmnt -no TARGET -T "$MEDIA_DIR")" == "$MEDIA_MOUNT" ]] || {
      echo "Refusing off-site media sync: $MEDIA_DIR is not on mountpoint $MEDIA_MOUNT" >&2
      exit 1
    }
  fi
  for extra_mnt in "${EXTRA_MEDIA_MOUNTS[@]}"; do
    mountpoint -q "$extra_mnt" || {
      echo "Refusing off-site media sync: library mount $extra_mnt is not mounted" >&2
      exit 1
    }
  done

  CFG_FILE=$(sudo find "$CFG_DIR" -maxdepth 1 -name 'arrstack-configs-*.tar.gz' -type f -print -quit)
  [[ -n "$CFG_FILE" ]] || { echo "Refusing off-site upload: no config archives found in $CFG_DIR" >&2; exit 1; }
  MEDIA_FILE=$(find "$MEDIA_DIR" \( -type d ! -readable -prune \) -o -type f -print -quit)
  [[ -n "$MEDIA_FILE" ]] || { echo "Refusing off-site media sync: no files found under $MEDIA_DIR" >&2; exit 1; }

  # Verify every library directory already backed up on the remote still exists and has files locally
  # (on S3/B2 object storage, prefixes appear only when backed-up files exist under them).
  REMOTE_ROOTS=$(rclone lsf --dirs-only b2crypt:)
  if printf '%s\n' "$REMOTE_ROOTS" | grep -qx 'media/'; then
    REMOTE_LIBS=$(rclone lsf --dirs-only b2crypt:media)
    while IFS= read -r sub; do
      sub="${sub%/}"
      [[ -n "$sub" ]] || continue
      [[ -d "$MEDIA_DIR/$sub" ]] || {
        echo "Refusing off-site media sync: $MEDIA_DIR/$sub is missing (unmounted library mount? If intentionally retired, purge b2crypt:media/$sub first)" >&2
        exit 1
      }
      SUB_FILE=$(find "$MEDIA_DIR/$sub" \( -type d ! -readable -prune \) -o -type f -print -quit)
      [[ -n "$SUB_FILE" ]] || {
        echo "Refusing off-site media sync: $MEDIA_DIR/$sub has no files (unmounted library mount? If intentionally retired, purge b2crypt:media/$sub first)" >&2
        exit 1
      }
    done <<< "$REMOTE_LIBS"
  fi

  # Config archives are root-owned mode 0600, so run config upload via sudo (or as root in a system timer;
  # if running as root, configure once with `sudo rclone config` and omit `--config`).
  sudo rclone --config "$HOME/.config/rclone/rclone.conf" copy "$CFG_DIR" b2crypt:configs --transfers 4
  rclone sync "$MEDIA_DIR" b2crypt:media --transfers 4 --bwlimit 10M --max-delete 50
)
```

### Stopping containers for a consistent snapshot

SQLite can be copied hot most of the time, but for a guaranteed-consistent config backup stop the stack first:

```bash
(
  set -euo pipefail
  ARCHIVE="$(pwd)/configs-$(date +%F).tar.gz"
  TMP=$(sudo mktemp "${ARCHIVE}.tmp.XXXXXX")
  cleanup() {
    if [[ -n "${TMP:-}" ]]; then sudo rm -f "$TMP"; fi
    docker compose -f ~/arrstack/docker-compose.yml start
  }
  trap cleanup EXIT
  docker compose -f ~/arrstack/docker-compose.yml stop
  sudo sh -c 'umask 077 && exec tar -czf "$1" -C "$2" arrstack/config arrstack/state.json arrstack/admin.txt' _ "$TMP" "$HOME"
  sudo tar -tzf "$TMP" >/dev/null
  sudo mv -f "$TMP" "$ARCHIVE"
  TMP=""
)
```

## Restore workflow

### Same host, rebuild from backup

Preserve `~/arrstack/data` (the default `storage_root`) in place while replacing the broken config/state so services never start against an empty library. Note: the archive preflight requires an `arrstack` release that includes `validate-state` (releases after v1.2.3). If the current `~/arrstack/state.json` is missing, unreadable, or corrupted so `arrstack uninstall` cannot run, first stop containers safely with steps 1 and 2 of [Corrupted state.json](../troubleshooting/reinstall-recovery.md#corrupted-statejson), then change `MANUAL_SHUTDOWN=0` to `MANUAL_SHUTDOWN=1` inside the block below (it still runs the full archive preflight and independently verifies zero containers remain for `~/arrstack` before moving files aside).

```bash
(
  set -euo pipefail
  trap 'echo "Restore aborted at line $LINENO" >&2' ERR
  ARCHIVE="/mnt/backup/arrstack-configs/arrstack-configs-2026-04-16.tar.gz"
  MANUAL_SHUTDOWN=0  # set to 1 ONLY after completing steps 1-2 of Corrupted state.json

  # 1. Install or upgrade the binary if missing or older than validate-state support
  HELP=$(arrstack --help 2>/dev/null || true)
  [[ "$HELP" == *validate-state* ]] || curl -fsSL https://lavx.github.io/arrstack/install.sh | bash -s -- --version
  HELP=$(arrstack --help 2>/dev/null || true)
  [[ "$HELP" == *validate-state* ]] || { echo "arrstack on PATH is too old (missing validate-state); upgrade it first." >&2; exit 1; }

  # 2. Verify the backup archive against the installer's exact StateSchema, admin.txt credentials,
  #    and config/ BEFORE stopping anything
  sudo tar -tzf "$ARCHIVE" arrstack/state.json arrstack/admin.txt arrstack/config >/dev/null
  sudo tar -xOzf "$ARCHIVE" arrstack/state.json | arrstack validate-state - >/dev/null
  ADMIN_TXT=$(sudo tar -xOzf "$ARCHIVE" arrstack/admin.txt)
  printf '%s\n' "$ADMIN_TXT" | grep -Eq '^username:[[:space:]]*[^[:space:]]'
  printf '%s\n' "$ADMIN_TXT" | grep -Eq '^password:[[:space:]]*[^[:space:]]'

  # 3. Guarded stop:
  #    - Normal path (MANUAL_SHUTDOWN=0): `arrstack uninstall` verifies Compose project ownership,
  #      stops containers, confirms zero remain, and cleans Bazarr+ OCI workers (exiting nonzero
  #      if OCI cleanup is incomplete so `set -e` aborts before moving config aside).
  #    - Missing/corrupted state.json path (MANUAL_SHUTDOWN=1): verifies zero containers remain
  #      for ~/arrstack after manual shutdown.
  if [[ "$MANUAL_SHUTDOWN" = "1" ]]; then
    INSTALL_DIR=$(realpath "$HOME/arrstack")
    WDIR_PS=$(docker ps -a --no-trunc --filter "label=com.docker.compose.project.working_dir" \
      --format '{"id":{{json .ID}},"dir":{{json (.Label "com.docker.compose.project.working_dir")}}}')
    while IFS= read -r line; do
      [[ -z "$line" ]] && continue
      cid=$(printf '%s' "$line" | jq -er '.id | select(type == "string" and length > 0)')
      wdir=$(printf '%s' "$line" | jq -er '.dir | select(type == "string" and length > 0)')
      if [[ -e "$wdir" && "$(realpath "$wdir")" = "$INSTALL_DIR" ]] || [[ "$wdir" = "$INSTALL_DIR" ]]; then
        echo "Refusing restore: container $cid still references $INSTALL_DIR" >&2
        exit 1
      fi
    done <<< "$WDIR_PS"
  else
    arrstack uninstall
  fi

  # 4. Move ONLY installer-owned config/state aside (leaving ~/arrstack/data untouched in place)
  BROKEN_DIR="$HOME/arrstack.broken.$(date +%s)"
  mkdir -p "$BROKEN_DIR"
  for item in config state.json admin.txt docker-compose.yml .env Caddyfile FIRST-RUN.md caddy; do
    if [[ -e "$HOME/arrstack/$item" ]]; then
      sudo mv "$HOME/arrstack/$item" "$BROKEN_DIR/"
    fi
  done

  # 5. Restore config tarball into $HOME (mkdir first so ~/arrstack stays user-owned)
  mkdir -p "$HOME/arrstack"
  sudo tar -xzf "$ARCHIVE" -C "$HOME"

  # 6. Verify configured storage_root, storage_root/media (real files present, not empty scaffolding),
  #    and extra_paths exist BEFORE starting containers (also verify `mountpoint -q` for external mounts;
  #    if a directory is intentionally empty, `touch <dir>/.arrstack-media` first)
  STORAGE_ROOT=$(jq -er '.storage_root | select(type == "string" and length > 0)' < ~/arrstack/state.json)
  test -d "$STORAGE_ROOT"
  test -d "$STORAGE_ROOT/media"
  MEDIA_FILE=$(find "$STORAGE_ROOT/media" \( -type d ! -readable -prune \) -o -type f -print -quit)
  [[ -n "$MEDIA_FILE" ]] || {
    echo "Refusing to start services: no files found under $STORAGE_ROOT/media (if intentionally empty, touch $STORAGE_ROOT/media/.arrstack-media first)" >&2
    exit 1
  }
  EXTRA_PATHS=$(jq -r '.extra_paths[]?' < ~/arrstack/state.json)
  while IFS= read -r extra; do
    [[ -z "$extra" ]] && continue
    test -d "$extra"
    EXTRA_FILE=$(find "$extra" \( -type d ! -readable -prune \) -o -type f -print -quit)
    [[ -n "$EXTRA_FILE" ]] || {
      echo "Refusing to start services: no files found under extra_path $extra (if intentionally empty, touch $extra/.arrstack-media first)" >&2
      exit 1
    }
  done <<< "$EXTRA_PATHS"
  echo "Verified media root: $STORAGE_ROOT"

  # 7. Rebuild Compose and start containers
  arrstack install --resume --yes
)
```

`--resume` loads the restored `state.json` into the interactive wizard so you can review or adjust settings before regenerating Compose and starting containers; add `--yes` (`arrstack install --resume --yes`) for unattended recovery that skips the wizard and goes straight to Compose generation and container start. The arr SQLite DBs under `config/` are already seeded, and the installer does not re-seed them.

### New host, lift and shift

Prereqs on the new host: Docker, Compose v2, `jq`, `rsync`, and your config + media backups. Because config archives are root-owned mode `0600`, copy the archive to the new host using `sudo` (for example `sudo rsync` or `sudo scp`), or run `sudo chown "$(id -u):$(id -g)" arrstack-configs-backup.tar.gz` before copying as your user.

```bash
(
  set -euo pipefail
  ARCHIVE="arrstack-configs-backup.tar.gz"
  TMP_STATE=""
  trap 'echo "Restore aborted at line $LINENO" >&2' ERR
  trap 'if [[ -n "${TMP_STATE:-}" ]]; then rm -f "$TMP_STATE"; fi' EXIT

  # 1. Install or upgrade the binary if missing or older than validate-state support
  HELP=$(arrstack --help 2>/dev/null || true)
  [[ "$HELP" == *validate-state* ]] || curl -fsSL https://lavx.github.io/arrstack/install.sh | bash -s -- --version
  HELP=$(arrstack --help 2>/dev/null || true)
  [[ "$HELP" == *validate-state* ]] || { echo "arrstack on PATH is too old (missing validate-state); upgrade it first." >&2; exit 1; }

  # 2. Refuse to overwrite any existing installer files or symlinks (prevents mixing restored DBs with live -wal/-shm files)
  for existing in docker-compose.yml state.json admin.txt config .env Caddyfile FIRST-RUN.md; do
    if [[ -e "$HOME/arrstack/$existing" || -L "$HOME/arrstack/$existing" ]]; then
      echo "Refusing restore: $HOME/arrstack/$existing already exists; use 'Same host, rebuild from backup'." >&2
      exit 1
    fi
  done

  # 3. Verify archive against the installer's exact StateSchema, admin.txt credentials, and config/ BEFORE extracting
  sudo tar -tzf "$ARCHIVE" arrstack/state.json arrstack/admin.txt arrstack/config >/dev/null
  sudo tar -xOzf "$ARCHIVE" arrstack/state.json | arrstack validate-state - >/dev/null
  ADMIN_TXT=$(sudo tar -xOzf "$ARCHIVE" arrstack/admin.txt)
  printf '%s\n' "$ADMIN_TXT" | grep -Eq '^username:[[:space:]]*[^[:space:]]'
  printf '%s\n' "$ADMIN_TXT" | grep -Eq '^password:[[:space:]]*[^[:space:]]'

  # 4. Extract configs (mkdir first so ~/arrstack stays user-owned; sudo reads root-owned 0600 archives)
  mkdir -p "$HOME/arrstack"
  sudo tar -xzf "$ARCHIVE" -C "$HOME"

  # 5. Reject any symlinks extracted from the archive, verify no nested mounts sit under config/,
  #    align ownership ONLY on restored installer files and config/ (leaving any pre-existing
  #    ~/arrstack/data media untouched), and atomically update puid/pgid/install_dir/storage_root
  NEW_UID=$(id -u)
  NEW_GID=$(id -g)
  NEW_DIR="$HOME/arrstack"
  for restored in state.json admin.txt FIRST-RUN.md config; do
    if [[ -L "$NEW_DIR/$restored" ]]; then
      echo "Refusing restore: archive extracted unexpected symlink at $NEW_DIR/$restored" >&2
      exit 1
    fi
  done
  REAL_CONFIG=$(realpath "$NEW_DIR/config")
  CONFIG_MOUNTS=$(findmnt -J -l -o TARGET | jq -r --arg p "$REAL_CONFIG/" '.. | objects | .target? // empty | select(startswith($p) or . == ($p | rtrimstr("/")))')
  if [[ -n "$CONFIG_MOUNTS" ]]; then
    echo "Refusing recursive chown: mount(s) found under $REAL_CONFIG" >&2
    exit 1
  fi
  sudo chown --no-dereference "${NEW_UID}:${NEW_GID}" "$NEW_DIR" "$NEW_DIR/state.json" "$NEW_DIR/admin.txt"
  if [[ -f "$NEW_DIR/FIRST-RUN.md" && ! -L "$NEW_DIR/FIRST-RUN.md" ]]; then
    sudo chown --no-dereference "${NEW_UID}:${NEW_GID}" "$NEW_DIR/FIRST-RUN.md"
  fi
  sudo chown -R --no-dereference "${NEW_UID}:${NEW_GID}" "$NEW_DIR/config"
  EXPECTED_STORAGE=$(jq -er --arg dir "$NEW_DIR" '
    if .storage_root == (.install_dir + "/data") then ($dir + "/data") else .storage_root end
  ' "$NEW_DIR/state.json")
  TMP_STATE=$(mktemp "$NEW_DIR/.state.tmp.XXXXXX")
  chmod 600 "$TMP_STATE"
  jq --argjson u "$NEW_UID" --argjson g "$NEW_GID" --arg dir "$NEW_DIR" --arg storage "$EXPECTED_STORAGE" '
    .puid = $u | .pgid = $g | .install_dir = $dir | .storage_root = $storage
  ' "$NEW_DIR/state.json" > "$TMP_STATE"
  arrstack validate-state "$TMP_STATE" >/dev/null
  jq -e --argjson u "$NEW_UID" --argjson g "$NEW_GID" --arg dir "$NEW_DIR" --arg storage "$EXPECTED_STORAGE" '
    .puid == $u and .pgid == $g and .install_dir == $dir and .storage_root == $storage
  ' "$TMP_STATE" >/dev/null
  mv -f "$TMP_STATE" "$NEW_DIR/state.json"
  TMP_STATE=""

  # 6. Create destination and restore media BEFORE starting containers
  STORAGE_ROOT="$EXPECTED_STORAGE"
  mkdir -p "$STORAGE_ROOT/media"
  rsync -aAXH /mnt/external/media/ "$STORAGE_ROOT/media/"

  # 7. Verify configured storage_root, storage_root/media (real files present, not empty scaffolding),
  #    and extra_paths exist before starting containers (also verify `mountpoint -q` for external mounts;
  #    if a directory is intentionally empty, `touch <dir>/.arrstack-media` first)
  test -d "$STORAGE_ROOT"
  test -d "$STORAGE_ROOT/media"
  MEDIA_FILE=$(find "$STORAGE_ROOT/media" \( -type d ! -readable -prune \) -o -type f -print -quit)
  [[ -n "$MEDIA_FILE" ]] || {
    echo "Refusing to start services: no files found under $STORAGE_ROOT/media (if intentionally empty, touch $STORAGE_ROOT/media/.arrstack-media first)" >&2
    exit 1
  }
  EXTRA_PATHS=$(jq -r '.extra_paths[]?' < "$NEW_DIR/state.json")
  while IFS= read -r extra; do
    [[ -z "$extra" ]] && continue
    test -d "$extra"
    EXTRA_FILE=$(find "$extra" \( -type d ! -readable -prune \) -o -type f -print -quit)
    [[ -n "$EXTRA_FILE" ]] || {
      echo "Refusing to start services: no files found under extra_path $extra (if intentionally empty, touch $extra/.arrstack-media first)" >&2
      exit 1
    }
  done <<< "$EXTRA_PATHS"

  # 8. Resume wizard to review settings, regenerate Compose, and start containers
  arrstack install --resume
)
```

### Single-service recovery

If only Sonarr is corrupted (power loss during write, for example):

```bash
(
  set -euo pipefail
  ARCHIVE="/mnt/backup/arrstack-configs/arrstack-configs-2026-04-16.tar.gz"

  # 1. Verify archive readability and the sonarr member BEFORE touching live config
  sudo tar -tzf "$ARCHIVE" arrstack/config/sonarr >/dev/null

  # 2. Stop sonarr and move its broken config aside (do not delete until verified)
  docker compose -f ~/arrstack/docker-compose.yml stop sonarr
  BROKEN_DIR="$HOME/arrstack/config/sonarr.broken.$(date +%s)"
  sudo mv ~/arrstack/config/sonarr "$BROKEN_DIR"

  # 3. Extract sonarr config with sudo (reads root-owned 0600 archive) and verify DB
  sudo tar -xzf "$ARCHIVE" -C "$HOME" arrstack/config/sonarr
  test -f ~/arrstack/config/sonarr/sonarr.db

  # 4. Restart sonarr ONLY after extraction and verification succeed
  docker compose -f ~/arrstack/docker-compose.yml start sonarr
  echo "Restored sonarr. Previous config preserved at: $BROKEN_DIR"
)
```

Once Sonarr is healthy, you can remove the old `sonarr.broken.*` directory (or move it back if you need to roll back).

## `--fresh` vs `--resume`, exactly

| Flag                | Touches `state.json` & `admin.txt`   | Touches `~/arrstack/config/`                                  | Touches `~/arrstack/data/` | When to use |
|---------------------|--------------------------------------|---------------------------------------------------------------|----------------------------|-------------|
| `--resume`          | Reads existing, rewrites at the end  | Leaves existing files, re-creates missing dirs and seed files | Leaves alone               | Continue after a partial install, restore, or repair missing config |
| `--fresh`           | **Deletes** existing, then writes fresh | **Deletes** `~/arrstack/config/` (plus `.env`, `docker-compose.yml`, `Caddyfile`, `caddy/`, `FIRST-RUN.md`, `install.log`, and Bazarr+ OCI cache volumes), then recreates fresh | Leaves alone               | Start over from a clean wizard and clean service databases without deleting media |
| `uninstall`         | Preserves                            | Preserves                                                     | Preserves                  | Stop running, remove Compose and Bazarr+ OCI containers/networks, keep everything on disk |
| `uninstall --purge` | **Deletes** `state.json` & `admin.txt` | **Deletes** `~/arrstack/config/` (plus Compose/Caddy/env files and Bazarr+ OCI cache volumes) | Preserves                  | Wipe stack configs and service databases while keeping media |

Both `--fresh` and `uninstall --purge` stop containers first, clean up Bazarr+ managed OCI resources, and recursively purge installer-owned files in `~/arrstack` (including `state.json`, `admin.txt`, and all service databases under `~/arrstack/config/`). If OCI cleanup was incomplete, `config/bazarr/provider_hub/oci_owner_id` is preserved in place as a partial purge so remaining OCI resources can still be removed, and `--fresh` aborts on partial purges (except benign root-owned Caddy `config/caddy/caddy/autosave.json` leftovers, which emit a warning because Caddy rewrites `autosave.json` on startup). Recursive purge checks `/proc/self/mountinfo` and Linux per-FD mount IDs and refuses to traverse mount boundaries (including same-filesystem bind mounts) at or beneath `~/arrstack/config/` or `~/arrstack/caddy/`; unmount any external mounts before purging. Your media under `storage_root` (default `~/arrstack/data/`) and `extra_paths` is preserved, and the installer refuses to install or purge if any configured media path falls inside a purge target such as `~/arrstack/config/` or `~/arrstack/caddy/`.

## Testing your backup

A backup you have never restored is a hope, not a backup. Quarterly drill:

1. Spin up a disposable Linux VM with Docker, Compose v2, `jq`, and `rsync`.
2. Copy the latest config tarball to it, and either attach your media backup or seed a disposable test file at `/mnt/external/media/movies/test.mkv` (matching the New host block's `/mnt/external/media/` source).
3. Install only the binary (`curl -fsSL https://lavx.github.io/arrstack/install.sh | bash -s -- --version`), then run the guarded "New host, lift and shift" restore block above.
4. Open Sonarr, check your series are visible.
5. Destroy the VM.

If that flow works end to end, you can restore for real on a bad night.

## What the installer does NOT back up for you

arrstack has no built-in scheduled backup yet. Arrange your own root cron entry or root system systemd timer pointing at the config snapshot script above (`sudo systemctl enable --now arrstack-backup.timer`, not `systemctl --user`, so root-owned Caddy config files under `config/caddy/caddy/` are readable unattended), plus a separate media rsync job.

## Next steps

- [09. Updating](09-updating.md): always take a Tier 1 backup before `arrstack update`.
- [05. Extra drives](05-extra-drives.md): extend your rsync target when you add storage.
- [01. Installation](01-installation.md): the `--fresh` and `--resume` flags your restore workflow depends on.
