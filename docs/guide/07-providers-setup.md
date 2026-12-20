# 07. Providers setup

The installer ships with 8 public indexers and a Bazarr+ config, but several services need you to log in with your own accounts before they work well: OpenSubtitles for better subtitle coverage, OpenRouter for the AI translator in Bazarr+, and sometimes private tracker API keys for Prowlarr. This page walks through each one and covers common indexer health problems.

## TL;DR

| Provider             | Where to configure                    | Cost                      | Needed for |
|----------------------|---------------------------------------|---------------------------|------------|
| OpenSubtitles.com    | Bazarr+, Subtitle Hub, My Providers   | Free tier OK, VIP better  | Most subtitle results |
| OpenSubtitles.org    | Bazarr+, Subtitle Hub, My Providers   | Free                      | Fallback catalogue, legacy site |
| Embedded Subtitles   | Bazarr+, Subtitle Hub, My Providers   | No login                  | Pulls subs already muxed into the file |
| Addic7ed             | Bazarr+, Subtitle Hub, My Providers   | Free account              | English/Spanish TV subs |
| YIFY Subtitles       | Bazarr+, Subtitle Hub, My Providers   | No login                  | Movie subs, wide language coverage |
| AI Translation       | Bazarr+, Translation                  | Free tier + pay per token | In-process AI subtitle translation (LavX fork) |
| Private indexers     | Prowlarr, Add Indexer                 | Depends                   | Private trackers in Sonarr/Radarr |

## Bazarr+ subtitle providers

Open Bazarr+ at http://localhost:6767, log in (admin credentials from `~/arrstack/admin.txt`), and go to **Subtitle Hub, My Providers** (`/subtitle-hub`; `/settings/providers` redirects there). The defaults enabled by the installer are the five providers listed under `general.enabled_providers` in `config.yaml`: `opensubtitlescom`, `opensubtitles`, `embeddedsubtitles`, `addic7ed`, `yifysubtitles`. Bazarr+ 2.8+ seeds these directly from its signed Subtitle Hub catalog on first boot. OpenSubtitles.com and Addic7ed need you to paste credentials, while the other three work without a login. FlareSolverr is wired automatically via `FLARESOLVERR_URL=http://flaresolverr:8191/v1` for any provider that needs Cloudflare solving (per-provider overrides and the UI global address take precedence over `FLARESOLVERR_URL`).

### OpenSubtitles.com (free tier vs VIP)

1. Register at https://www.opensubtitles.com/.
2. Bazarr+, Settings, Providers, OpenSubtitles.com.

| Field         | Value |
|---------------|-------|
| Username      | your email or username |
| Password      | account password |
| VIP           | check if you have a paid plan |

Free tier: 20 downloads per day. Hit it, and Bazarr+ silently stops finding subs for the rest of the day. VIP: 1000 per day.

If you run a large library, VIP at a few dollars a month saves hours of "missing subs" frustration. Free is fine for a few new releases per week.

### Addic7ed

1. Register at https://www.addic7ed.com/.
2. In Bazarr+ provider settings, set Username, Password, Random user-agent.

Addic7ed limits you to 10 downloads per day without a VIP upgrade. Good for English and Spanish TV, weaker for movies. Keep it enabled as a fallback.

### Embedded Subtitles and YIFY Subtitles

No login required for either one. They are enabled by default alongside OpenSubtitles and Addic7ed. Leave them on: Embedded rips subs already muxed into the file (and Bazarr+ 2.8+ adds extraction, editing, and Tesseract OCR for PGS/VobSub tracks), and YIFY Subtitles is a solid free fallback for movies.

### OpenSubtitles.org (legacy)

Different site from OpenSubtitles.com and also enabled by default as the `opensubtitles` Subtitle Hub plugin. Free, no account needed. The `.com` version is the maintained one and should be preferred when it has a match; the `.org` plugin is kept on as a fallback with FlareSolverr wired automatically.

## In-process AI translation (Bazarr+ 2.8+)

Bazarr+ 2.8+ runs AI subtitle translation directly in-process via its built-in **Translation** page (`/translation`) and seeded `ai_translator` plugin. No separate `ai-subtitle-translator` sidecar container or port 8765 is needed. You can configure failover connections across OpenRouter, OpenAI-compatible endpoints (OpenAI, Ollama, LM Studio), Google Gemini, or AI Harnesses (`claude -p`, Codex CLI, OpenCode), alongside the seeded Google Translate engine.

> **Bring your own key.** OpenRouter has a free tier with rate-limited models, so you can test translation at zero cost before putting a card on file. Paid models run a few cents per movie. Requests go directly from your Bazarr+ container to the model provider you configure.

### Configure OpenRouter (or another backend)

1. Sign up at https://openrouter.ai/ (or prepare an OpenAI-compatible / Gemini key).
2. In Bazarr+, open **Translation** (`http://localhost:6767/translation`) from the main sidebar.
3. Add an **OpenRouter** (or Gemini / OpenAI-compatible) connection, paste your API key, pick a model (such as `google/gemini-2.5-flash-lite`), test the connection, and save.
4. Optional: browse **Plugins** (`http://localhost:6767/plugins`) to install Bazarr+ 2.8.3+ extensions such as **AI Subtitle Repair** or **Subtitle Workflows**.

### Managed Docker OCI plugins (AI Harness, Whisper GPU)

Bazarr+ 2.8+ can also launch managed Docker OCI containers from **Plugin Hub** (such as **AI Harness** for Claude Code / Codex CLI / OpenCode, **Whisper GPU (NVIDIA CUDA)**, and **Whisper GPU (AMD / Intel Vulkan)**). Note that arrstack already deploys an external FlareSolverr container wired via `FLARESOLVERR_URL`, which takes precedence over Bazarr+'s managed FlareSolverr plugin.

Because Docker Engine API write access (`CONTAINERS`, `IMAGES`, `NETWORKS`, `VOLUMES`, `POST`) is host root-equivalent, this option is off by default in the wizard. When enabled, `bazarr-docker-proxy` (`lscr.io/linuxserver/socket-proxy`) sits on an internal-only network (`bazarr_docker_api`) inaccessible to other arrstack services, though still reachable by plugin processes running inside the Bazarr+ container.

To enable or disable it, toggle **Bazarr+ Docker OCI plugins** under **SYSTEM** in `arrstack install` (reconfigure merges existing `config.yaml` and preserves your settings and `secrets_encryption_key`). Disabling it automatically stops and removes Bazarr+-managed OCI containers and networks owned by this install (preserving any labelled cache volumes such as downloaded Whisper models). To inspect or remove remaining resources manually, check the install owner ID in `config/bazarr/provider_hub/oci_owner_id`, list containers (`docker ps -a --filter label=bazarr-plus.managed=true --filter label=bazarr-plus.owner=<id>`), networks (`docker network ls --filter label=bazarr-plus.managed=true --filter label=bazarr-plus.owner=<id>`), and cache volumes (`docker volume ls --filter label=bazarr-plus.managed=true --filter label=bazarr-plus.owner=<id>`), then remove them with `docker rm -f <id>`, `docker network rm <id>`, and `docker volume rm <name>`.

Trigger a manual translation on one item first. Open a movie in Bazarr+, Actions, Translate to test cost and quality. Then enable automatic translation if you want it.

## Private indexers in Prowlarr

If you use private trackers, add them alongside the 8 public ones the installer seeded.

1. Prowlarr, Indexers, Add Indexer.
2. Search the definition by name.
3. Fill in the credentials the tracker gave you (API key, passkey, RSS key).
4. **Important:** before saving, click the Sync Profiles tab, attach the `flaresolverr` tag only if the tracker sits behind Cloudflare. Most private trackers do not.
5. Save. Test. Push to Sonarr and Radarr via Prowlarr's Sync button if it does not auto-sync.

### Why the tag matters at create time

The installer's Prowlarr bootstrap attaches `flaresolverr` to the 8 public indexers **at creation time**. Prowlarr does not re-evaluate FlareSolverr routing on subsequent edits. If you add a new public indexer by hand and forget the tag, FlareSolverr will not be consulted, and searches will fail with HTTP 403 on the first Cloudflare challenge.

To fix after the fact:

1. Indexers, edit the problem indexer.
2. Remove it, then re-add it with the tag attached before first save.

Yes, this is annoying. It is a Prowlarr behavior, not an arrstack bug.

## Common indexer health issues

Prowlarr shows a red ring next to unhealthy indexers. Click it to see the error.

| Error                                  | Cause | Fix |
|----------------------------------------|-------|-----|
| `HTTP 403 from Cloudflare challenge`   | FlareSolverr skipped or down | Check tag, check `docker ps | grep flaresolverr` |
| `HTTP 429 rate limited`                | Too many queries in short window | Prowlarr, indexer, Settings, Query Limit, raise interval |
| `Search cap reached`                   | Daily limit, usually free-tier indexers | Wait, or upgrade |
| `DNS resolution failed`                | Container lost network | `docker compose restart prowlarr` |
| `SSL handshake failed`                 | Indexer moved domains | Check the indexer's Reddit/Discord, update definition |
| `Captcha required`                     | Site now requires human login | Definition may be dead. Remove the indexer. |

### Checking FlareSolverr

```bash
# Is it up?
docker ps | grep flaresolverr

# Is it solving?
curl -X POST http://localhost:8191/v1 \
  -H 'Content-Type: application/json' \
  -d '{"cmd":"request.get","url":"https://www.google.com","maxTimeout":60000}' | jq .status
# Expect "ok"
```

If the FS container is churning CPU, the site's challenge changed. Update the FS image: `arrstack update` usually fixes it.

### When a public indexer dies

Public indexers come and go. The installer's seed list reflects what worked at install time. When one dies:

1. Remove it in Prowlarr to stop the red ring from spamming health checks.
2. Check https://prowlarr.servarr.com/ for the current list of working definitions.
3. Add a replacement through Prowlarr's indexer picker. Remember the FlareSolverr tag.

## Testing the full subtitle chain

Pick a recent movie you already have, delete its subs, force a search.

```bash
# Find a movie
ls ~/arrstack/data/media/movies/ | tail -1

# Delete existing subs
rm ~/arrstack/data/media/movies/"Some Movie (2024)"/*.srt

# In Bazarr+ UI: Movies, click the movie, Search subtitles
# Watch History for provider responses and scores
```

You should see Bazarr+ try the enabled providers in priority order: OpenSubtitles.com first (highest score), then OpenSubtitles.org, Embedded, Addic7ed, and YIFY Subtitles. If everything misses and an AI translation backend is configured, Bazarr+ translates in-process.

## Rate limit budgets at a glance

| Provider               | Free cap        | Paid cap         |
|------------------------|-----------------|------------------|
| OpenSubtitles.com      | 20/day          | 1000/day (VIP)   |
| OpenSubtitles.org      | Small daily cap | Higher with VIP  |
| Embedded Subtitles     | N/A (local)     | N/A              |
| Addic7ed               | 10/day          | Higher with VIP  |
| YIFY Subtitles         | No official cap | N/A              |
| OpenRouter             | Free-tier models, rate-limited | Pay per token on your card |

Bazarr+ queries providers sequentially, so the default 5-provider fan-out already adds a couple of seconds per search. If you want faster searches, disable the providers you never hit in your target languages.

## Next steps

- [03. Daily use](03-daily-use.md): watch the subtitle chain run end-to-end on a real import.
- [02. First run](02-first-run.md): Prowlarr health and indexer smoke test.
- [09. Updating](09-updating.md): FlareSolverr breaks often, update as needed.
