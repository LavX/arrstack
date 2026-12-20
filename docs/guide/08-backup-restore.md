# 08. Backup and restore

Your media library is irreplaceable to you. Your configs took an hour of tuning to get right. This page tells you exactly what to back up (and what not to waste space on), how to restore to a fresh box, and what `--fresh` versus `--resume` actually do to your data.

## TL;DR

```bash
# Backup: state + configs + media (media is the big one; uses sudo so root-owned Caddy state is included)
ARCHIVE="arrstack-configs-$(date +%F).tar.gz"
sudo tar -czf "$ARCHIVE" -C "$HOME" arrstack/state.json arrstack/admin.txt arrstack/config && \
  sudo chmod 600 "$ARCHIVE" && sudo tar -tzf "$ARCHIVE" >/dev/null

# Media: rsync to a separate disk, nightly
rsync -aAX --delete ~/arrstack/data/media/ /mnt/backup/media/

# Restore on a new box (or same host without overwriting existing ~/arrstack/data)
sudo tar -xzf arrstack-configs-YYYY-MM-DD.tar.gz -C "$HOME"
arrstack install --resume --yes    # recreate compose/containers over restored state + config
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

Add to a cron line or systemd timer:

```bash
#!/bin/bash
set -euo pipefail
DEST=/mnt/backup/arrstack-configs
ARCHIVE="$DEST/arrstack-configs-$(date +%F).tar.gz"
mkdir -p "$DEST"

# Run with sudo (or as root in cron/systemd) so root-owned Caddy state under
# config/caddy/caddy/ does not cause tar to exit with permission errors.
sudo tar -czf "$ARCHIVE" \
  --exclude='arrstack/config/jellyfin/cache' \
  --exclude='arrstack/config/jellyfin/metadata' \
  --exclude='arrstack/config/jellyfin/transcodes' \
  -C "$HOME" \
  arrstack/state.json \
  arrstack/admin.txt \
  arrstack/config \
  arrstack/FIRST-RUN.md

sudo chmod 600 "$ARCHIVE"
sudo tar -tzf "$ARCHIVE" >/dev/null

# Keep last 14 (only runs after tar and archive verification succeed)
ls -1t "$DEST"/arrstack-configs-*.tar.gz | tail -n +15 | xargs -r sudo rm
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
rclone sync /mnt/backup/arrstack-configs b2:arrstack-backups/configs --transfers 4
rclone sync ~/arrstack/data/media       b2:arrstack-backups/media    --transfers 4 --bwlimit 10M
```

For sensitive data use `rclone config` with a `crypt` remote wrapping the bucket.

### Stopping containers for a consistent snapshot

SQLite can be copied hot most of the time, but for a guaranteed-consistent config backup stop the stack first:

```bash
(
  set -euo pipefail
  ARCHIVE="configs-$(date +%F).tar.gz"
  trap 'docker compose -f ~/arrstack/docker-compose.yml start' EXIT
  docker compose -f ~/arrstack/docker-compose.yml stop
  sudo tar -czf "$ARCHIVE" -C "$HOME" arrstack/config arrstack/state.json arrstack/admin.txt
  sudo chmod 600 "$ARCHIVE"
  sudo tar -tzf "$ARCHIVE" >/dev/null
)
```

## Restore workflow

### Same host, rebuild from backup

Preserve `~/arrstack/data` (the default `storage_root`) in place while replacing the broken config/state so services never start against an empty library:

```bash
(
  set -euo pipefail

  # 1. Stop containers cleanly
  docker compose -f ~/arrstack/docker-compose.yml down

  # 2. Move ONLY installer-owned config/state aside (leaving ~/arrstack/data untouched in place)
  BROKEN_DIR="$HOME/arrstack.broken.$(date +%s)"
  mkdir -p "$BROKEN_DIR"
  for item in config state.json admin.txt docker-compose.yml .env Caddyfile FIRST-RUN.md; do
    if [[ -e "$HOME/arrstack/$item" ]]; then
      sudo mv "$HOME/arrstack/$item" "$BROKEN_DIR/"
    fi
  done

  # 3. Restore config tarball into $HOME (extracts arrstack/state.json, arrstack/admin.txt, arrstack/config)
  sudo tar -xzf /mnt/backup/arrstack-configs/arrstack-configs-2026-04-16.tar.gz -C "$HOME"

  # 4. Verify configured storage_root exists and points to your media before starting containers
  STORAGE_ROOT=$(jq -er '.storage_root' < ~/arrstack/state.json)
  test -d "$STORAGE_ROOT"
  echo "Verified media root: $STORAGE_ROOT"
)

# 5. Reinstall the binary if missing
curl -fsSL https://lavx.github.io/arrstack/install.sh | bash

# 6. Rebuild compose and bring up (use --yes to skip the interactive wizard)
arrstack install --resume --yes
```

`--resume` loads the restored `state.json` into the interactive wizard so you can review or adjust settings before regenerating Compose and starting containers; add `--yes` (`arrstack install --resume --yes`) for unattended recovery that skips the wizard and goes straight to Compose generation and container start. The arr SQLite DBs under `config/` are already seeded, and the installer does not re-seed them.

### New host, lift and shift

Prereqs on the new host: Docker, Compose v2, same PUID/PGID as the old host (or chown everything on restore). Install command:

```bash
# 1. Install binary
curl -fsSL https://lavx.github.io/arrstack/install.sh | bash

# 2. Restore configs to the same layout
mkdir -p ~/arrstack
tar -xzf arrstack-configs-backup.tar.gz -C ~/

# 3. Restore media (this takes hours to days depending on size)
rsync -aAXH /mnt/external/media/ ~/arrstack/data/media/

# 4. Resume wizard to regenerate compose
arrstack install --resume
```

If PUID/PGID differ, chown first:

```bash
sudo chown -R $(id -u):$(id -g) ~/arrstack
```

### Single-service recovery

If only Sonarr is corrupted (power loss during write, for example):

```bash
docker compose -f ~/arrstack/docker-compose.yml stop sonarr
rm -rf ~/arrstack/config/sonarr
tar -xzf /mnt/backup/arrstack-configs/arrstack-configs-2026-04-16.tar.gz \
  -C ~/ arrstack/config/sonarr
docker compose -f ~/arrstack/docker-compose.yml start sonarr
```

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

arrstack has no built-in scheduled backup yet. Arrange your own cron line or systemd timer pointing at a script that runs the tarball and rsync commands from the Backup command recipes section above. Enable with `systemctl --user enable --now your-timer.timer`.

## Next steps

- [09. Updating](09-updating.md): always take a Tier 1 backup before `arrstack update`.
- [05. Extra drives](05-extra-drives.md): extend your rsync target when you add storage.
- [01. Installation](01-installation.md): the `--fresh` and `--resume` flags your restore workflow depends on.
