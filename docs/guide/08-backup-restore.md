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

# Media: rsync to a separate disk, nightly
rsync -aAX --delete ~/arrstack/data/media/ /mnt/backup/media/

# Restore on a NEW box (same user/UID; if UID or username differs, see "New host, lift and shift" below;
# for the same host, see "Same host, rebuild from backup" below)
(
  set -euo pipefail
  ARCHIVE="arrstack-configs-YYYY-MM-DD.tar.gz"
  command -v arrstack >/dev/null 2>&1 || curl -fsSL https://lavx.github.io/arrstack/install.sh | bash -s -- --version
  sudo tar -tzf "$ARCHIVE" arrstack/state.json arrstack/admin.txt arrstack/config >/dev/null
  sudo tar -xOzf "$ARCHIVE" arrstack/state.json | jq -e '
    .schema_version == 1 and (.installer_version | type == "string") and
    (.install_dir | type == "string" and length > 0) and
    (.storage_root | type == "string" and length > 0) and
    (.admin.username | type == "string" and length > 0) and
    (.services_enabled | type == "array") and
    (.gpu.vendor | IN("intel","amd","nvidia","none")) and
    (.remote_access.mode | IN("none","duckdns","cloudflare")) and
    (.local_dns.enabled | type == "boolean") and (.local_dns.tld | type == "string") and
    (.vpn.enabled | type == "boolean") and (.timezone | type == "string") and
    (.puid | type == "number") and (.pgid | type == "number") and
    (.api_keys | type == "object")
  ' >/dev/null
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
  MEDIA_CONTENTS=$(ls -A -- "$STORAGE_ROOT/media")
  [[ -n "$MEDIA_CONTENTS" ]] || { echo "Refusing restore: $STORAGE_ROOT/media is empty" >&2; exit 1; }
  EXTRA_PATHS=$(jq -r '.extra_paths[]?' < ~/arrstack/state.json)
  while IFS= read -r extra; do
    [[ -z "$extra" ]] && continue
    test -d "$extra"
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

test -f "$SRC_HOME/arrstack/state.json"
mkdir -p "$DEST"
chmod 700 "$DEST"

MEMBERS=(arrstack/state.json arrstack/admin.txt arrstack/config)
if [[ -f "$SRC_HOME/arrstack/FIRST-RUN.md" ]]; then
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

```bash
rsync -aAXH --info=progress2 --delete \
  ~/arrstack/data/media/ /mnt/backup/media/
```

`-H` preserves hardlinks. Drop it if your backup target is a different filesystem type that does not support them (for example, SMB).

### Off-site: rclone to an S3-compatible bucket

```bash
# One-time: configure a remote named "b2"
rclone config

# Daily: encrypt and sync
# Config archives are root-owned mode 0600, so run config sync via sudo (or as root in a system timer;
# if running as root, configure once with `sudo rclone config` and omit `--config`).
sudo rclone --config "$HOME/.config/rclone/rclone.conf" sync /mnt/backup/arrstack-configs b2:arrstack-backups/configs --transfers 4
rclone sync ~/arrstack/data/media       b2:arrstack-backups/media    --transfers 4 --bwlimit 10M
```

For sensitive data use `rclone config` with a `crypt` remote wrapping the bucket.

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

Preserve `~/arrstack/data` (the default `storage_root`) in place while replacing the broken config/state so services never start against an empty library. Note: if the current `~/arrstack/state.json` is missing, unreadable, or corrupted so `arrstack uninstall` cannot run, first stop containers safely with steps 1 and 2 of [Corrupted state.json](../troubleshooting/reinstall-recovery.md#corrupted-statejson), then run the block below with `MANUAL_SHUTDOWN=1` (it still runs the full archive preflight and independently verifies zero containers remain for `~/arrstack` before moving files aside).

```bash
(
  set -euo pipefail
  ARCHIVE="/mnt/backup/arrstack-configs/arrstack-configs-2026-04-16.tar.gz"

  # 1. Reinstall the binary if missing (pass --version so install.sh does not launch the wizard)
  command -v arrstack >/dev/null 2>&1 || curl -fsSL https://lavx.github.io/arrstack/install.sh | bash -s -- --version

  # 2. Verify the backup archive is readable and contains valid state.json (all mandatory StateSchema fields),
  #    admin.txt credentials, and config/ BEFORE stopping anything
  sudo tar -tzf "$ARCHIVE" arrstack/state.json arrstack/admin.txt arrstack/config >/dev/null
  sudo tar -xOzf "$ARCHIVE" arrstack/state.json | jq -e '
    .schema_version == 1 and (.installer_version | type == "string") and
    (.install_dir | type == "string" and length > 0) and
    (.storage_root | type == "string" and length > 0) and
    (.admin.username | type == "string" and length > 0) and
    (.services_enabled | type == "array") and
    (.gpu.vendor | IN("intel","amd","nvidia","none")) and
    (.remote_access.mode | IN("none","duckdns","cloudflare")) and
    (.local_dns.enabled | type == "boolean") and (.local_dns.tld | type == "string") and
    (.vpn.enabled | type == "boolean") and (.timezone | type == "string") and
    (.puid | type == "number") and (.pgid | type == "number") and
    (.api_keys | type == "object")
  ' >/dev/null
  ADMIN_TXT=$(sudo tar -xOzf "$ARCHIVE" arrstack/admin.txt)
  printf '%s\n' "$ADMIN_TXT" | grep -Eq '^username:[[:space:]]*[^[:space:]]'
  printf '%s\n' "$ADMIN_TXT" | grep -Eq '^password:[[:space:]]*[^[:space:]]'

  # 3. Guarded stop:
  #    - Normal path: `arrstack uninstall` verifies Compose project ownership, stops containers,
  #      confirms zero remain, and cleans Bazarr+ OCI workers.
  #    - Missing/corrupted state.json path: run with MANUAL_SHUTDOWN=1 after completing steps 1-2
  #      of reinstall-recovery.md#corrupted-statejson (still verifies zero containers remain).
  if [[ "${MANUAL_SHUTDOWN:-0}" = "1" ]]; then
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

  # 6. Verify configured storage_root, storage_root/media (non-empty), and extra_paths exist BEFORE starting containers
  #    (also check `mountpoint -q /path/to/mount` if your media lives on a separate drive)
  STORAGE_ROOT=$(jq -er '.storage_root | select(type == "string" and length > 0)' < ~/arrstack/state.json)
  test -d "$STORAGE_ROOT"
  test -d "$STORAGE_ROOT/media"
  MEDIA_CONTENTS=$(ls -A -- "$STORAGE_ROOT/media")
  [[ -n "$MEDIA_CONTENTS" ]] || {
    echo "Refusing to start services: $STORAGE_ROOT/media is empty (unmounted drive?)" >&2
    exit 1
  }
  EXTRA_PATHS=$(jq -r '.extra_paths[]?' < ~/arrstack/state.json)
  while IFS= read -r extra; do
    [[ -z "$extra" ]] && continue
    test -d "$extra"
  done <<< "$EXTRA_PATHS"
  echo "Verified media root: $STORAGE_ROOT"

  # 7. Rebuild Compose and start containers
  arrstack install --resume --yes
)
```

`--resume` loads the restored `state.json` into the interactive wizard so you can review or adjust settings before regenerating Compose and starting containers; add `--yes` (`arrstack install --resume --yes`) for unattended recovery that skips the wizard and goes straight to Compose generation and container start. The arr SQLite DBs under `config/` are already seeded, and the installer does not re-seed them.

### New host, lift and shift

Prereqs on the new host: Docker, Compose v2, and your config + media backups. Because config archives are root-owned mode `0600`, copy the archive to the new host using `sudo` (for example `sudo rsync` or `sudo scp`), or run `sudo chown "$(id -u):$(id -g)" arrstack-configs-backup.tar.gz` before copying as your user.

```bash
(
  set -euo pipefail
  ARCHIVE="arrstack-configs-backup.tar.gz"
  TMP_STATE=""
  trap 'if [[ -n "${TMP_STATE:-}" ]]; then rm -f "$TMP_STATE"; fi' EXIT

  # 1. Install binary if missing (pass --version so install.sh does not launch the wizard)
  command -v arrstack >/dev/null 2>&1 || curl -fsSL https://lavx.github.io/arrstack/install.sh | bash -s -- --version

  # 2. Verify archive (mandatory StateSchema fields, admin.txt credentials, and config/) BEFORE extracting
  sudo tar -tzf "$ARCHIVE" arrstack/state.json arrstack/admin.txt arrstack/config >/dev/null
  sudo tar -xOzf "$ARCHIVE" arrstack/state.json | jq -e '
    .schema_version == 1 and (.installer_version | type == "string") and
    (.install_dir | type == "string" and length > 0) and
    (.storage_root | type == "string" and length > 0) and
    (.admin.username | type == "string" and length > 0) and
    (.services_enabled | type == "array") and
    (.gpu.vendor | IN("intel","amd","nvidia","none")) and
    (.remote_access.mode | IN("none","duckdns","cloudflare")) and
    (.local_dns.enabled | type == "boolean") and (.local_dns.tld | type == "string") and
    (.vpn.enabled | type == "boolean") and (.timezone | type == "string") and
    (.puid | type == "number") and (.pgid | type == "number") and
    (.api_keys | type == "object")
  ' >/dev/null
  ADMIN_TXT=$(sudo tar -xOzf "$ARCHIVE" arrstack/admin.txt)
  printf '%s\n' "$ADMIN_TXT" | grep -Eq '^username:[[:space:]]*[^[:space:]]'
  printf '%s\n' "$ADMIN_TXT" | grep -Eq '^password:[[:space:]]*[^[:space:]]'

  # 3. Extract configs (mkdir first so ~/arrstack stays user-owned; sudo reads root-owned 0600 archives)
  mkdir -p "$HOME/arrstack"
  sudo tar -xzf "$ARCHIVE" -C "$HOME"

  # 4. Align ownership and state.json puid/pgid/install_dir (and default ~/arrstack/data storage_root
  #    if the username changed on the new host) BEFORE reading state.json as your user
  NEW_UID=$(id -u)
  NEW_GID=$(id -g)
  sudo chown -R "${NEW_UID}:${NEW_GID}" "$HOME/arrstack"
  TMP_STATE=$(mktemp "$HOME/arrstack/.state.tmp.XXXXXX")
  chmod 600 "$TMP_STATE"
  jq --argjson u "$NEW_UID" --argjson g "$NEW_GID" --arg dir "$HOME/arrstack" '
    .puid = $u
    | .pgid = $g
    | (if .storage_root == (.install_dir + "/data") then .storage_root = ($dir + "/data") else . end)
    | .install_dir = $dir
  ' "$HOME/arrstack/state.json" > "$TMP_STATE"
  jq -e --argjson u "$NEW_UID" --argjson g "$NEW_GID" '.puid == $u and .pgid == $g and (.storage_root | length > 0)' "$TMP_STATE" >/dev/null
  mv -f "$TMP_STATE" "$HOME/arrstack/state.json"
  TMP_STATE=""

  # 5. Create destination and restore media BEFORE starting containers
  STORAGE_ROOT=$(jq -er '.storage_root | select(type == "string" and length > 0)' < "$HOME/arrstack/state.json")
  mkdir -p "$STORAGE_ROOT/media"
  rsync -aAXH /mnt/external/media/ "$STORAGE_ROOT/media/"

  # 6. Verify configured storage_root, storage_root/media (non-empty), and extra_paths exist
  #    before starting containers (also check `mountpoint -q` for external mounts)
  test -d "$STORAGE_ROOT"
  test -d "$STORAGE_ROOT/media"
  MEDIA_CONTENTS=$(ls -A -- "$STORAGE_ROOT/media")
  [[ -n "$MEDIA_CONTENTS" ]] || {
    echo "Refusing to start services: $STORAGE_ROOT/media is empty (unmounted or not restored?)" >&2
    exit 1
  }
  EXTRA_PATHS=$(jq -r '.extra_paths[]?' < "$HOME/arrstack/state.json")
  while IFS= read -r extra; do
    [[ -z "$extra" ]] && continue
    test -d "$extra"
  done <<< "$EXTRA_PATHS"

  # 7. Resume wizard to review settings, regenerate Compose, and start containers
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

Both `--fresh` and `uninstall --purge` stop containers first, clean up Bazarr+ managed OCI resources, and recursively purge installer-owned files in `~/arrstack` (including `state.json`, `admin.txt`, and all service databases under `~/arrstack/config/`). If OCI cleanup was incomplete, `config/bazarr/provider_hub/oci_owner_id` is preserved in place as a partial purge so remaining OCI resources can still be removed. Warning: recursive purge traverses bind-mounted configuration directories inside `~/arrstack/config/`, so unmount any external bind mounts under `config/` before running `--fresh` or `uninstall --purge`. Your media under `storage_root` (default `~/arrstack/data/`) and `extra_paths` is preserved, and the installer refuses to install or purge if any configured media path falls inside a purge target such as `~/arrstack/config/` or `~/arrstack/caddy/`.

## Testing your backup

A backup you have never restored is a hope, not a backup. Quarterly drill:

1. Spin up a disposable Linux VM.
2. Copy the latest config tarball to it.
3. Install arrstack, restore the tarball, run `--resume`.
4. Open Sonarr, check your series are visible.
5. Destroy the VM.

If that flow works end to end, you can restore for real on a bad night.

## What the installer does NOT back up for you

arrstack has no built-in scheduled backup yet. Arrange your own root cron entry or root system systemd timer pointing at the config snapshot script above (`sudo systemctl enable --now arrstack-backup.timer`, not `systemctl --user`, so root-owned Caddy config files under `config/caddy/caddy/` are readable unattended), plus a separate media rsync job.

## Next steps

- [09. Updating](09-updating.md): always take a Tier 1 backup before `arrstack update`.
- [05. Extra drives](05-extra-drives.md): extend your rsync target when you add storage.
- [01. Installation](01-installation.md): the `--fresh` and `--resume` flags your restore workflow depends on.
