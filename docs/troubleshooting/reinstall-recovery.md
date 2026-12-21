# Reinstall and recovery

When something is wrong enough that re-running the wizard is the fastest fix. This page explains which command to use when, and exactly what survives each one.

---

## Pick the right command

| You want to... | Command | Media | state.json | Configs (`config/`) | admin.txt | Bazarr+ OCI cache volumes |
|---|---|---|---|---|---|---|
| Fix a half-finished install | `arrstack install --resume` | keep | rewritten at end | rewritten in place | rewritten | keep |
| Start completely over, same machine | `arrstack install --fresh` | keep | **deleted**, then rewritten | **deleted** (entire `config/` tree), then recreated | **deleted**, then rewritten | **deleted** |
| Stop running, keep everything | `arrstack uninstall` | keep | keep | keep | keep | keep (OCI containers/networks removed) |
| Remove stack and configs, keep media | `arrstack uninstall --purge` | keep | **deleted** | **deleted** (entire `config/` tree) | **deleted** | **deleted** |
| Nuke the media too | See "full wipe" below | manual | manual | manual | manual | manual |

"Keep" means the file is untouched on disk. "Rewritten" means the installer overwrites the file with freshly rendered content. "Deleted" means the file or directory is recursively purged from `<install-dir>` (`state.json`, `state.json.tmp`, `admin.txt`, `docker-compose.yml`, `.env`, `Caddyfile`, `FIRST-RUN.md`, `install.log`, `caddy/`, and `config/`).

Media under `storage_root` (default `~/arrstack/data/`) and `extra_paths` is preserved; the installer refuses to install or purge if any configured media path falls inside a purge target such as `<install-dir>/config/` or `<install-dir>/caddy/`. You delete media yourself, deliberately, with `rm`.

**Partial purge and bind-mount notes:**
- If Bazarr+ managed OCI cleanup was incomplete (for example, Docker was unreachable), `config/bazarr/provider_hub/oci_owner_id` is preserved in place so orphan cleanup can still be run later, and `arrstack install --fresh` aborts on partial purges (except benign root-owned Caddy `config/caddy/caddy/autosave.json` leftovers, which emit a warning and continue because Caddy rewrites `autosave.json` on startup).
- Recursive purge checks `/proc/self/mountinfo` and Linux per-FD mount IDs and refuses to run or traverse across mount boundaries (including same-filesystem bind mounts) at or beneath `<install-dir>/config/` or `<install-dir>/caddy/`. Unmount any external bind-mounted config directories before running `--fresh` or `uninstall --purge`.

---

## Command reference

### arrstack install --resume

Reads the existing `state.json`, skips the wizard for anything already answered, and re-runs the whole wiring pipeline. Use it when:

- An earlier install crashed mid-way and `state.json` exists but `install_completed_at` is missing.
- A service's config got corrupted and you want the installer to rewrite it.
- You changed something on the host (added a GPU, joined the docker group, mounted a new drive) and want the stack to pick it up.

Re-running is safe: every wiring step is idempotent. Existing API keys, admin passwords, indexers, and library entries are reused, not recreated.

```bash
arrstack install --resume
arrstack install --resume --install-dir /opt/arrstack
```

For a script, remote shell, or any non-interactive run, add `--yes`. It skips
the wizard, reads `state.json` and `admin.txt`, and reruns the full pipeline
without rotating the password:

```bash
arrstack install --resume --yes
```

### arrstack install --fresh

Stops existing containers, cleans up Bazarr+ managed OCI resources (including cache volumes), recursively purges all installer-owned files in `<install-dir>` (`state.json`, `state.json.tmp`, `admin.txt`, `docker-compose.yml`, `.env`, `Caddyfile`, `FIRST-RUN.md`, `install.log`, `caddy/`, and the entire `config/` tree including service databases), and then walks the wizard from scratch.

Back up `<install-dir>/config/` to an external directory outside `<install-dir>` BEFORE running `--fresh` if you want to keep service databases. Media under `storage_root` and `extra_paths` is preserved (as long as it is not nested inside a purge target like `config/` or `caddy/`, which the installer refuses to purge).

Use when:
- You want a clean rebuild from zero (new configs and service databases) while keeping your media files.
- You have already backed up what you need externally and want to discard the old stack state completely.

```bash
arrstack install --fresh
```

### arrstack uninstall

Runs `docker compose down --remove-orphans`, removes Bazarr+ managed OCI containers and networks, and exits (exiting nonzero and keeping `config/bazarr/provider_hub/oci_owner_id` if Bazarr+ OCI cleanup is incomplete). Nothing in `<install-dir>` or your media directory is deleted:

- `~/arrstack/state.json` stays
- `~/arrstack/docker-compose.yml` stays
- `~/arrstack/config/*` stays
- `~/arrstack/admin.txt` stays
- `storage_root` (media) and Bazarr+ OCI cache volumes stay

To bring everything back:
```bash
docker compose -f ~/arrstack/docker-compose.yml up -d
```

### arrstack uninstall --purge

Stops existing containers, removes Bazarr+ managed OCI containers, networks, and cache volumes, and recursively deletes all installer-owned files in `<install-dir>`: `state.json`, `state.json.tmp`, `admin.txt`, `docker-compose.yml`, `.env`, `Caddyfile`, `FIRST-RUN.md`, `install.log`, `caddy/`, and `config/` (including all service databases). Media under `storage_root` and `extra_paths` is preserved (the installer refuses `--purge` if any configured media path falls inside a purge target).

```bash
arrstack uninstall --purge
arrstack install --fresh        # optional: rebuild from a clean config tree
```

If Bazarr+ OCI cleanup was incomplete, `config/bazarr/provider_hub/oci_owner_id` is preserved in place as a partial purge and the command exits nonzero so orphan cleanup can still be run later (and automated scripts abort before touching media). The uninstall command prints the preserved `storage_root` path before it exits.

### Full wipe (install dir + primary media root)

The installer never deletes your media directory for you. If you want to wipe the install directory and your primary `storage_root` (note: any additional `extra_paths[]` drives and Caddy's unnamed `/data` Docker volume are not removed automatically and can be inspected/deleted separately):

```bash
(
  set -euo pipefail
  INSTALL_DIR=$(realpath ~/arrstack)
  REAL_HOME=$(realpath "$HOME")

  # 1. Capture and validate the canonical storage root BEFORE purging state.json
  STORAGE_ROOT=$(jq -er '.storage_root | select(type == "string" and length > 0)' < "$INSTALL_DIR/state.json")
  [[ "$STORAGE_ROOT" = /* ]] || { echo "Refusing relative storage_root: $STORAGE_ROOT" >&2; exit 1; }
  REAL_STORAGE=$(realpath "$STORAGE_ROOT")
  case "$REAL_STORAGE" in
    /|/home|/root|/mnt|/media|/run/media|/srv|/var|/var/lib|/opt|/usr|/etc|/boot|/tmp)
      echo "Refusing dangerous storage_root: $REAL_STORAGE" >&2
      exit 1
      ;;
  esac
  if [[ "$REAL_STORAGE" =~ ^/home/[^/]+$ ]]; then
    echo "Refusing top-level home directory as storage_root: $REAL_STORAGE" >&2
    exit 1
  fi
  if [[ "$REAL_HOME" = "$REAL_STORAGE" || "$REAL_HOME" = "$REAL_STORAGE"/* || "$INSTALL_DIR" = "$REAL_STORAGE" || "$INSTALL_DIR" = "$REAL_STORAGE"/* ]]; then
    echo "Refusing storage_root that equals or contains HOME or INSTALL_DIR: $REAL_STORAGE" >&2
    exit 1
  fi

  # 1b. Refuse if any configured extra_path or nested mount (including same-filesystem bind mounts)
  #     lives inside $REAL_STORAGE, so additional drives and nested mounts are never deleted unexpectedly
  EXTRA_PATHS=$(jq -r '.extra_paths[]?' < "$INSTALL_DIR/state.json")
  while IFS= read -r extra; do
    [[ -z "$extra" ]] && continue
    [[ "$extra" = /* ]] || { echo "Refusing relative extra_path: $extra" >&2; exit 1; }
    REAL_EXTRA=$(realpath "$extra")
    if [[ "$REAL_EXTRA" = "$REAL_STORAGE" || "$REAL_EXTRA" = "$REAL_STORAGE"/* ]]; then
      echo "Refusing full wipe: extra_path $REAL_EXTRA is nested inside $REAL_STORAGE" >&2
      exit 1
    fi
  done <<< "$EXTRA_PATHS"
  NESTED_MOUNTS=$(findmnt -J -l -o TARGET | jq -r --arg p "$REAL_STORAGE/" '.. | objects | .target? // empty | select(startswith($p))')
  if [[ -n "$NESTED_MOUNTS" ]]; then
    echo "Refusing full wipe: nested mount(s) found under $REAL_STORAGE:" >&2
    printf '%s\n' "$NESTED_MOUNTS" >&2
    exit 1
  fi

  # 2. Require an interactive terminal and explicit confirmation of the exact resolved media path
  [[ -t 0 ]] || { echo "Refusing non-interactive deletion." >&2; exit 1; }
  read -r -p "Type DELETE to permanently wipe $REAL_STORAGE and purge $INSTALL_DIR: " CONFIRM </dev/tty
  [[ "$CONFIRM" = "DELETE" ]] || { echo "Aborted." >&2; exit 1; }

  # 3. Stop containers, remove Bazarr+ OCI resources, and purge installer files and config/
  #    (uninstall --purge exits nonzero if OCI cleanup is incomplete, so set -e aborts before any media deletion)
  arrstack uninstall --purge

  # 4. Defense-in-depth: abort before wiping media if any config/ path or symlink was preserved
  #    (covers preserved oci_owner_id, unreadable directories, or dangling symlinks)
  if [[ -e "$INSTALL_DIR/config" || -L "$INSTALL_DIR/config" ]]; then
    echo "Purge left $INSTALL_DIR/config behind (for example incomplete OCI cleanup or root-owned files); resolve it before wiping media." >&2
    exit 1
  fi

  # 5. Re-check nested mounts immediately before deletion, then delete the verified primary media root
  #    (if $REAL_STORAGE is itself a mount point, clear its contents instead of attempting to rmdir it)
  NESTED_MOUNTS=$(findmnt -J -l -o TARGET | jq -r --arg p "$REAL_STORAGE/" '.. | objects | .target? // empty | select(startswith($p))')
  if [[ -n "$NESTED_MOUNTS" ]]; then
    echo "Refusing full wipe: nested mount(s) appeared under $REAL_STORAGE:" >&2
    printf '%s\n' "$NESTED_MOUNTS" >&2
    exit 1
  fi
  if mountpoint -q -- "$REAL_STORAGE"; then
    find "$REAL_STORAGE" -mindepth 1 -maxdepth 1 -xdev -exec rm -rf --one-file-system -- {} +
  else
    rm -rf --one-file-system -- "${REAL_STORAGE:?}"
  fi

  # 6. Remove the now-empty install directory if nothing custom remains inside it
  rmdir "$INSTALL_DIR" 2>/dev/null || true

  # 7. List remaining Docker volumes for manual inspection (never bulk-delete by name prefix)
  docker volume ls
)
```

Inspect the listed Docker volumes and remove only those you know belong exclusively to this stack (for example `docker volume rm <volume-name>`). There is no undo.

---

## What lives where

```
~/arrstack/
├── state.json               # installer source of truth (zod-validated, 0600)
├── docker-compose.yml       # regenerated by install/update
├── .env                     # secrets: PUID, PGID, ENCRYPTION_KEY, VPN creds
├── admin.txt                # seeded admin credentials (0600)
├── config/                  # per-service configs, bind-mounted into containers
│   ├── qbittorrent/
│   ├── sonarr/
│   ├── radarr/
│   ├── prowlarr/
│   ├── bazarr/config/config.yaml
│   ├── jellyfin/
│   ├── jellyseerr/
│   ├── trailarr/
│   ├── caddy/
│   └── recyclarr/
└── data/                    # DEFAULT storage_root (wizard default)
    ├── torrents/{tv,movies,music,books}/
    └── media/{tv,movies,music}/
```

Other likely storage roots (you chose these yourself in the wizard):
- `/srv/arrstack/` (needs sudo)
- `/mnt/nas/arrstack/` (NAS-backed)
- paths under `extra_paths[]` if you added multiple drives

---

## Recovery scenarios

### Half-finished install

You ran `arrstack install`, it errored midway, and now `docker compose ps` shows some containers up and some missing.

```bash
jq -r 'if .install_completed_at then "complete" else "incomplete" end' ~/arrstack/state.json
# "incomplete" -> just resume
arrstack install --resume
```

If resume fails at the same step, run `arrstack doctor` and look at the specific failure. The "Container status" section pinpoints which service is stuck.

### Corrupted state.json

`arrstack doctor` or `install --resume` throws a zod validation error. `state.json` is not parseable or is missing required fields.

Note that `arrstack install --fresh` refuses to purge when an existing `state.json` cannot be verified, so media locations are never left unguarded. Run the guarded subshell below to verify Compose project ownership (so a colliding project name in another directory is never touched), stop containers, confirm zero containers remain, and copy BOTH `state.json` and `config/` into a unique `mktemp -d` directory **outside** `~/arrstack` with recursive `diff -rq` verification and a `.verified` sentinel file. Because it runs with `set -euo pipefail`, any shutdown, `mktemp`, copy, or verification failure aborts immediately:
```bash
(
  set -euo pipefail
  INSTALL_DIR=$(realpath ~/arrstack)

  # 1. Verify every container under this Compose project belongs to ~/arrstack before stopping
  PROJ=$(docker compose -f "$INSTALL_DIR/docker-compose.yml" config --format json | jq -er '.name | select(type == "string" and length > 0)')
  PROJ_PS=$(docker ps -a --no-trunc --filter "label=com.docker.compose.project=$PROJ" \
    --format '{"id":{{json .ID}},"dir":{{json (.Label "com.docker.compose.project.working_dir")}}}')
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    cid=$(printf '%s' "$line" | jq -er '.id | select(type == "string" and length > 0)')
    wdir=$(printf '%s' "$line" | jq -er '.dir | select(type == "string" and length > 0)')
    [[ "$(realpath "$wdir")" = "$INSTALL_DIR" ]] || {
      echo "Refusing to stop foreign container $cid (working_dir=$wdir)" >&2
      exit 1
    }
  done <<< "$PROJ_PS"

  # 2. Stop containers and independently verify ZERO containers remain for $INSTALL_DIR before copying SQLite databases
  docker compose -f "$INSTALL_DIR/docker-compose.yml" down
  REMAINING=$(docker compose -f "$INSTALL_DIR/docker-compose.yml" ps -a -q)
  test -z "$REMAINING"
  WDIR_PS=$(docker ps -a --no-trunc --filter "label=com.docker.compose.project.working_dir" \
    --format '{"id":{{json .ID}},"dir":{{json (.Label "com.docker.compose.project.working_dir")}}}')
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    cid=$(printf '%s' "$line" | jq -er '.id | select(type == "string" and length > 0)')
    wdir=$(printf '%s' "$line" | jq -er '.dir | select(type == "string" and length > 0)')
    if [[ -e "$wdir" && "$(realpath "$wdir")" = "$INSTALL_DIR" ]] || [[ "$wdir" = "$INSTALL_DIR" ]]; then
      echo "Refusing to copy SQLite databases: container $cid still references $INSTALL_DIR" >&2
      exit 1
    fi
  done <<< "$WDIR_PS"

  # 3. Inspect state.json to confirm media is NOT under ~/arrstack/config/ or ~/arrstack/caddy/
  cat "$INSTALL_DIR/state.json"

  # 4. Create the unique backup dir inside the guarded block, copy (with sudo for root-owned Caddy state), and verify recursively
  BACKUP_DIR=$(mktemp -d "$HOME/arrstack-recovery-$(date +%Y%m%d-%H%M%S)-XXXXXX")
  sudo cp -a "$INSTALL_DIR/config" "${BACKUP_DIR:?}/config"
  cp "$INSTALL_DIR/state.json" "${BACKUP_DIR:?}/state.json.broken"
  cmp -s "$INSTALL_DIR/state.json" "${BACKUP_DIR:?}/state.json.broken"
  sudo diff -rq "$INSTALL_DIR/config" "${BACKUP_DIR:?}/config"
  touch "${BACKUP_DIR:?}/.verified"
  echo "Verified backup in: $BACKUP_DIR"
)
```

Two paths:

1. **Hand-fix `state.json` (preserves all existing service configs and databases).** Check the zod schema in `src/state/schema.ts` to see required keys. Common fixes: missing `schema_version: 1`, `services_enabled` not an array, `gpu.vendor` outside the allowed set. Once repaired, run:
```bash
arrstack install --resume
```

2. **Rebuild from scratch with `--fresh` (wipes `~/arrstack/config/`).** Only run this after the subshell above exits `0` and prints `Verified backup in: ...`, and after confirming your media is NOT under `config/` or `caddy/`. Set `BACKUP_DIR` to the exact path printed above; the command checks for `.verified` before moving `state.json` and running `--fresh`:
```bash
BACKUP_DIR="/path/printed/above"
test -f "${BACKUP_DIR:?Set BACKUP_DIR to the verified backup path printed above}/.verified" && \
  mv ~/arrstack/state.json "${BACKUP_DIR}/state.json.broken" && \
  arrstack install --fresh
# answer the wizard with values from "${BACKUP_DIR}/state.json.broken"
```
Media under `storage_root` survives, while service databases start fresh (or can be manually restored from `"${BACKUP_DIR}/config"` while containers are stopped).

### Wiped config directory, media intact

Happens when someone runs `rm -rf ~/arrstack/config` but your `storage_root` lives elsewhere.

```bash
arrstack install --resume
```

The installer rebuilds every config from the catalog and wiring. API keys for Sonarr/Radarr/Prowlarr come back as new values and get written to `state.json.api_keys`. Jellyfin and Jellyseerr bootstraps re-run; your admin credentials in `admin.txt` still apply.

Your media is untouched, so libraries re-scan without data loss.

### Wrong install dir picked during wizard

You accepted `~/arrstack` but meant `/srv/arrstack`. Note that the wizard's default media directory is `~/arrstack/data`, so **do not run `rm -rf ~/arrstack`** before checking or moving your media! The guarded subshell below refuses symlink, non-directory, unreadable, or non-empty destinations BEFORE touching anything, uses `arrstack uninstall` (which enforces Compose project ownership checks), backs up and verifies `state.json`, `admin.txt`, and `config/` (using `sudo` for root-owned Caddy state) into a unique `mktemp -d` directory, and ONLY runs `arrstack uninstall --purge` and the new install if every preceding step succeeds:

```bash
(
  set -euo pipefail
  DEST=/srv/arrstack

  # 1. Refuse symlink, non-directory, unreadable, or non-empty destination BEFORE modifying the current stack
  if [[ -L "$DEST" ]]; then
    echo "Refusing symlink destination: $DEST" >&2
    exit 1
  fi
  if [[ -e "$DEST" ]]; then
    [[ -d "$DEST" ]] || { echo "Refusing non-directory destination: $DEST" >&2; exit 1; }
    CONTENTS=$(ls -A -- "$DEST")
    [[ -z "$CONTENTS" ]] || { echo "Refusing non-empty destination: $DEST" >&2; exit 1; }
  fi

  # 2. Capture storage_root BEFORE purging state.json
  STORAGE_ROOT=$(jq -er '.storage_root | select(type == "string" and length > 0)' < ~/arrstack/state.json)
  echo "Media root: $STORAGE_ROOT"

  # 3. Guarded stop (checks Compose project ownership and confirms zero containers remain)
  arrstack uninstall

  # 4. Back up and verify state.json, admin.txt, and config/ (with sudo for root-owned Caddy state) BEFORE any purge
  BACKUP_DIR=$(mktemp -d "$HOME/arrstack-relocate-$(date +%Y%m%d-%H%M%S)-XXXXXX")
  cp -p ~/arrstack/state.json "${BACKUP_DIR:?}/state.json"
  cmp -s ~/arrstack/state.json "${BACKUP_DIR:?}/state.json"
  if [[ -f ~/arrstack/admin.txt ]]; then
    cp -p ~/arrstack/admin.txt "${BACKUP_DIR:?}/admin.txt"
    cmp -s ~/arrstack/admin.txt "${BACKUP_DIR:?}/admin.txt"
  fi
  sudo cp -a ~/arrstack/config "${BACKUP_DIR:?}/config"
  sudo diff -rq ~/arrstack/config "${BACKUP_DIR:?}/config"
  echo "Verified backup in: $BACKUP_DIR"

  # 5. Purge installer-owned files in ~/arrstack (preserves ~/arrstack/data)
  arrstack uninstall --purge

  # 6. Create the new install dir (non-recursive chown on the verified-empty destination)
  sudo mkdir -p "$DEST"
  sudo chown "$(id -u):$(id -g)" "$DEST"

  # 7. If your media was at the default ~/arrstack/data, move it to /srv/arrstack/data
  #    (or leave it in place and point the wizard's storage_root at it)
  if [[ "$STORAGE_ROOT" = "$HOME/arrstack/data" && -d "$HOME/arrstack/data" ]]; then
    mv "$HOME/arrstack/data" "$DEST/data"
  fi

  # 8. Remove ~/arrstack ONLY if it is now empty
  rmdir ~/arrstack 2>/dev/null || true

  # 9. Install into the new directory (set storage_root to /srv/arrstack/data in the wizard if you moved media there)
  arrstack install --fresh --install-dir "$DEST"
)
```

Your previous `state.json`, `admin.txt`, and `config/` remain in the printed `BACKUP_DIR` if you need to reference old settings or restore service databases into `/srv/arrstack/config` (stop the new stack with `arrstack uninstall --install-dir /srv/arrstack`, copy the desired service folder back with `sudo cp -a`, and run `arrstack install --resume --yes --install-dir /srv/arrstack`).

### Docker was reinstalled or the daemon reset

Containers are gone but volumes, configs, and media still exist.

```bash
arrstack install --resume
```

Compose recreates the network and containers from the same config tree.

### Stack works, but one service is wedged

Do not reinstall the whole stack. Target one service:

```bash
export COMPOSE="docker compose -f ~/arrstack/docker-compose.yml"
$COMPOSE stop sonarr
$COMPOSE rm -f sonarr
$COMPOSE up -d sonarr
arrstack logs sonarr
```

If the service's config is the problem:
```bash
$COMPOSE stop sonarr
mv ~/arrstack/config/sonarr ~/arrstack/config/sonarr.bak
arrstack install --resume
# the wiring step recreates sonarr's config fresh
```

### Migrating to a new machine

See [08. Backup and restore](../guide/08-backup-restore.md) for full details. Short version:

1. On the old machine, stop the stack and archive configs/state (without `data/`) into a verified root-owned mode `0600` tarball:
   ```bash
   (
     set -euo pipefail
     arrstack uninstall
     ARCHIVE="$(pwd)/arrstack-configs.tar.gz"
     TMP=$(sudo mktemp "${ARCHIVE}.tmp.XXXXXX")
     trap 'if [[ -n "${TMP:-}" ]]; then sudo rm -f "$TMP"; fi' EXIT
     sudo sh -c 'umask 077 && exec tar -czf "$1" -C "$2" arrstack/state.json arrstack/admin.txt arrstack/config' _ "$TMP" "$HOME"
     sudo tar -tzf "$TMP" >/dev/null
     sudo mv -f "$TMP" "$ARCHIVE"
     TMP=""
   )
   ```
2. Copy `arrstack-configs.tar.gz` and your media (`<storage_root>/media/`, default `~/arrstack/data/media/`) to the new machine. Because the archive is root-owned mode `0600`, copy it with `sudo` (for example `sudo rsync` or `sudo scp`), or run `sudo chown "$(id -u):$(id -g)" arrstack-configs.tar.gz` before copying as your user.
3. On the new machine, run the guarded restore block in [New host, lift and shift](../guide/08-backup-restore.md#new-host-lift-and-shift) (which installs `arrstack` via `bash -s -- --version` without launching the wizard, validates `state.json` and `admin.txt` before extracting, aligns ownership and `puid`/`pgid`, restores media into `<storage_root>/media/`, verifies `storage_root` and `extra_paths`, and then runs `arrstack install --resume`).
4. `arrstack doctor` should report green.

---

## What the installer never touches

- Your media library files under `storage_root` and `extra_paths[]` (the installer refuses to install or purge if any configured media path falls inside a purge target such as `<install-dir>/config/` or `<install-dir>/caddy/`).
- Docker daemon config (`/etc/docker/daemon.json`).
- Firewall rules (UFW, firewalld, nftables).
- systemd services outside of Docker.
- `/etc/hosts`, `/etc/resolv.conf`.

If one of those needs changing, you do it by hand.
