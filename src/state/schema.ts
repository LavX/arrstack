import { z } from "zod";

export const StrictIsoDatetime = z.string().datetime({ offset: true });
// Require a non-'@' first character (e.g. `admin` or `user@example.com`, never
// `@int`/`@none`/`@str`/`@format` which Dynaconf evaluates as conversion
// directives even inside double-quoted YAML strings in Bazarr+'s config.yaml).
export const ADMIN_USERNAME_RE = /^[A-Za-z0-9._-][A-Za-z0-9._@-]{0,63}$/;

export const PendingHubJobSchema = z.preprocess(
  (v) =>
    v === null || (typeof v === "number" && Number.isInteger(v))
      ? { job_id: v }
      : v,
  z.object({
    job_id: z.number().int().nullable(),
    session: z.string().trim().min(1).optional(),
    awaiting_session: z.boolean().optional(),
  }),
);
export type PendingHubJob = z.infer<typeof PendingHubJobSchema>;

export const StateSchema = z.object({
  schema_version: z.literal(1),
  installer_version: z.string(),
  install_dir: z.string(),
  storage_root: z.string(),
  extra_paths: z.array(z.string()).default([]),
  admin: z.object({
    // Keep schema_version 1 deserialization permissive so legacy installs with
    // spaces or non-ASCII usernames remain readable by update/doctor/uninstall.
    // New usernames are validated against ADMIN_USERNAME_RE on install/wizard submit.
    username: z.string().min(1),
  }),
  services_enabled: z.array(z.string()),
  gpu: z.object({
    vendor: z.enum(["intel", "amd", "nvidia", "none"]),
    device_name: z.string().optional(),
    render_gid: z.number().optional(),
    video_gid: z.number().optional(),
  }),
  remote_access: z.object({
    mode: z.enum(["none", "duckdns", "cloudflare"]),
    domain: z.string().optional(),
    token: z.string().optional(),
  }),
  local_dns: z.object({
    enabled: z.boolean(),
    tld: z.string(),
    // When true (default), install the dnsmasq container so hostnames
    // resolve LAN-wide. When false, Caddy still serves vhosts on :80 but
    // clients need their own /etc/hosts entries.
    install_dnsmasq: z.boolean().default(true),
  }),
  vpn: z.object({
    enabled: z.boolean(),
    // VPN_SERVICE_PROVIDER for gluetun: "mullvad" | "protonvpn" | "custom" | etc.
    // When vpn.enabled is false, this is omitted. When gluetun is selected but
    // no real provider was chosen yet, "custom" is a safe placeholder.
    provider: z.string().optional(),
    // VPN protocol. Only wireguard is wired end-to-end in the wizard today;
    // openvpn support would need user/password fields.
    type: z.enum(["wireguard", "openvpn"]).optional(),
    // WireGuard credentials. For provider-based flows (mullvad, protonvpn)
    // the server key/endpoint comes from gluetun's built-in server list, so
    // only private_key + addresses are required.
    private_key: z.string().optional(),
    addresses: z.string().optional(),
    // Optional server selection hint (e.g. "Switzerland"). Mapped to
    // SERVER_COUNTRIES when non-empty.
    countries: z.string().optional(),
    // Custom-provider-only fields. When provider === "custom" the user
    // provides the full server tuple since gluetun has no built-in data.
    endpoint_ip: z.string().optional(),
    endpoint_port: z.number().optional(),
    server_public_key: z.string().optional(),
  }),
  timezone: z.string(),
  puid: z.number(),
  pgid: z.number(),
  // ISO 639-1 codes (e.g. "en", "hu"). Bazarr seeds a default language profile
  // from this list. English-only is the safest out-of-the-box default.
  subtitle_languages: z.array(z.string().length(2)).default(["en"]),
  // Opt-in Docker OCI managed container runtime for Bazarr+ 2.8+ Plugin Hub
  // (AI Harness, Whisper GPU CUDA/Vulkan, managed FlareSolverr). Deploys a
  // scoped socket proxy on an internal-only Docker network reachable only by
  // Bazarr+. Off by default because Docker API write access is host
  // root-equivalent.
  bazarr_managed_containers: z.boolean().optional(),
  // Set once arrstack proves this Compose project owned and removed a retired
  // ai-subtitle-translator container; cleared after Bazarr+ confirms the
  // legacy-translator-stopped announcement. Preserves retry authorization if
  // the initial confirmation attempt fails (e.g. slow first boot or 401/5xx).
  bazarr_legacy_translator_confirm_pending: z.boolean().optional(),
  // ISO timestamp captured immediately after `verifyLegacyTranslatorContainersRemoved`
  // proves the owned ai-subtitle-translator container is gone. Malformed
  // persisted values normalize to undefined so readState() never aborts while
  // keeping bazarr_legacy_translator_confirm_pending intact.
  bazarr_legacy_translator_removed_at: z.preprocess(
    (v) => (StrictIsoDatetime.safeParse(v).success ? v : undefined),
    StrictIsoDatetime.optional(),
  ),
  // Default Bazarr+ Subtitle Hub provider IDs that arrstack has already
  // provisioned for this install. Bazarr+ deletes installation rows after
  // removal completes, so update/reconfigure uses this list to avoid
  // silently reinstalling providers the user deliberately removed.
  bazarr_providers_provisioned: z.array(z.string()).optional(),
  // Accepted HTTP 202 Subtitle Hub install jobs whose polling timed out before
  // reaching a terminal state; reconciled on the next update/reconfigure via
  // GET /api/system/jobs?id=<jobId> so completed-then-removed providers are
  // never reinstalled while failed jobs can still be retried.
  bazarr_providers_pending_jobs: z.record(z.string(), PendingHubJobSchema).optional(),
  api_keys: z.record(z.string(), z.string()),
  // Long-lived generated secrets that are NOT service API keys but must still
  // survive reconfigure/resume. Rotating the Flask secret would invalidate all
  // Bazarr sessions. translator_encryption_key is retained as optional so
  // pre-2.8 state.json files still parse cleanly.
  secrets: z
    .object({
      translator_encryption_key: z.string().optional(),
      bazarr_flask_secret: z.string().optional(),
    })
    .default({}),
  install_started_at: z.string().datetime().optional(),
  install_completed_at: z.string().datetime().optional(),
  // Set by Step 8b / mid-install snapshots and cleared only by the final state
  // write, so doctor detects interrupted reconfigures even across backward clock steps.
  install_in_progress: z.boolean().optional(),
  // Set before atomically replacing an existing Caddyfile (single-file Docker
  // bind mount) and cleared only after `docker compose up -d --force-recreate --no-deps caddy`
  // succeeds, so interrupted runs or failed recreations retry on the next run.
  caddy_recreate_pending: z.boolean().optional(),
  // Set before restarting an existing Bazarr+ container to load rewritten
  // config.yaml credentials and cleared only after restart or recreation succeeds,
  // so neither a resumed install nor a subsequent update can leave stale auth active.
  bazarr_restart_pending: z.boolean().optional(),
  // Expected Bazarr+ auth.type persisted alongside bazarr_restart_pending so
  // interrupted installs and subsequent updates verify that auth was not
  // silently disabled (`null`) or switched to an unexpected mode before clearing
  // the restart obligation.
  bazarr_restart_expected_auth_type: z
    .union([z.literal("form"), z.literal("basic"), z.null()])
    .optional(),
  // Minimum Bazarr+ auth.session_generation required on disk before a pending
  // restart obligation (`bazarr_restart_pending`) may be satisfied and cleared.
  // Prevents `arrstack update` from accepting a config.yaml rolled back to an
  // earlier generation with a previous PBKDF2 hash of the same password.
  bazarr_restart_expected_session_generation: z
    .union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)])
    .optional(),
  // Durable high-water mark for Bazarr+ auth.session_generation so recreating a
  // missing/empty config.yaml over an existing install strictly advances past
  // every previously issued generation even across clock rollbacks or retries.
  // Serialized as a JSON number up to Number.MAX_SAFE_INTEGER and as a decimal
  // string above that so arbitrary non-negative integers round-trip losslessly.
  bazarr_session_generation: z
    .union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)])
    .optional(),
  last_updated_at: z.string().datetime().optional(),
});

export type State = z.infer<typeof StateSchema>;
