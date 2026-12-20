import YAML from "yaml";
import { renderFile } from "./engine.js";

export interface BazarrConfigOptions {
  username: string;
  // Bazarr+ expects "pbkdf2:<salt_hex>:<hash_hex>" (SHA-256, 600k iters).
  // Build it with bazarrPbkdf2Hash(), NOT bcrypt (Bazarr+ does not accept bcrypt).
  passwordHash: string;
  // Bazarr's own API key (32 hex chars). Separate from the arr apps' API keys.
  bazarrApiKey: string;
  // Flask session signing secret (32 hex chars).
  flaskSecretKey: string;
  sonarrApiKey: string;
  radarrApiKey: string;
}

export function renderBazarrConfig(opts: BazarrConfigOptions): string {
  return renderFile("bazarr-config.yaml.hbs", { ...opts });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// Merge installer-owned wiring keys into an existing Bazarr+ config.yaml
// without clobbering Bazarr+-managed secrets or user customizations.
// In particular, Bazarr+ 2.8+ stores its Fernet master key under
// general.secrets_encryption_key; dropping it makes encrypted DB credentials
// (arr_instances, translator keys, AI Harness creds) undecryptable.
export function readExistingBazarrApiKey(existingYaml: string): string | undefined {
  try {
    const parsed = YAML.parse(existingYaml) as { auth?: { apikey?: unknown } } | null;
    const key = parsed?.auth?.apikey;
    return typeof key === "string" && key.trim() ? key.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function mergeBazarrConfig(
  existingYaml: string,
  opts: BazarrConfigOptions,
): string {
  const parsed = YAML.parse(existingYaml);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("existing Bazarr config.yaml is not a YAML mapping");
  }
  const doc = parsed as Record<string, unknown>;

  const auth = asRecord(doc.auth);
  if (!auth.apikey) auth.apikey = opts.bazarrApiKey;
  if (!auth.type) auth.type = "form";
  if (!auth.username) auth.username = opts.username;
  if (!auth.password) auth.password = opts.passwordHash;
  doc.auth = auth;

  const general = asRecord(doc.general);
  if (!general.flask_secret_key) general.flask_secret_key = opts.flaskSecretKey;
  if (general.setup_complete === undefined) general.setup_complete = true;
  if (general.trusted_proxy === undefined) general.trusted_proxy = "127.0.0.1";
  doc.general = general;

  if (opts.sonarrApiKey) {
    const sonarr = asRecord(doc.sonarr);
    if (!sonarr.apikey) sonarr.apikey = opts.sonarrApiKey;
    if (!sonarr.ip) sonarr.ip = "sonarr";
    if (!sonarr.port) sonarr.port = 8989;
    doc.sonarr = sonarr;
    if (general.use_sonarr === undefined) general.use_sonarr = true;
  }

  if (opts.radarrApiKey) {
    const radarr = asRecord(doc.radarr);
    if (!radarr.apikey) radarr.apikey = opts.radarrApiKey;
    if (!radarr.ip) radarr.ip = "radarr";
    if (!radarr.port) radarr.port = 7878;
    doc.radarr = radarr;
    if (general.use_radarr === undefined) general.use_radarr = true;
  }

  return YAML.stringify(doc);
}
