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

export interface MergeBazarrConfigOptions {
  // Force-write auth.apikey (used when state.json lacks the plaintext key and
  // config.yaml only holds an enc:v1:... ciphertext we cannot send as X-API-KEY).
  forceApiKey?: boolean;
  // Sync auth.username and auth.password when auth is enabled (non-null) so an
  // admin password rotation during reconfigure keeps Bazarr+ in sync with
  // admin.txt. Never re-enables explicitly disabled auth (auth.type === null).
  syncCredentials?: boolean;
}

// Bazarr+ 2.8+ encrypts stored secrets in config.yaml with a versioned prefix
// (e.g. "enc:v1:..."). Those ciphertexts cannot be used directly as X-API-KEY.
const ENCRYPTED_SECRET_RE = /^enc:v\d+:/;

export function isEncryptedBazarrSecret(value: unknown): boolean {
  return typeof value === "string" && ENCRYPTED_SECRET_RE.test(value.trim());
}

export function renderBazarrConfig(opts: BazarrConfigOptions): string {
  return renderFile("bazarr-config.yaml.hbs", { ...opts });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// Read plaintext auth.apikey from an existing Bazarr+ config.yaml.
// Ignores Bazarr+ 2.8+ encrypted ciphertext (enc:v1:...) so ciphertext is never
// adopted as an HTTP X-API-KEY header.
export function readExistingBazarrApiKey(existingYaml: string): string | undefined {
  try {
    const parsed = YAML.parse(existingYaml) as { auth?: { apikey?: unknown } } | null;
    const key = parsed?.auth?.apikey;
    if (typeof key !== "string") return undefined;
    const trimmed = key.trim();
    if (!trimmed || isEncryptedBazarrSecret(trimmed)) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

export function hasEncryptedBazarrApiKey(existingYaml: string): boolean {
  try {
    const parsed = YAML.parse(existingYaml) as { auth?: { apikey?: unknown } } | null;
    return isEncryptedBazarrSecret(parsed?.auth?.apikey);
  } catch {
    return false;
  }
}

// Merge installer-owned wiring keys into an existing Bazarr+ config.yaml
// without clobbering Bazarr+-managed secrets or user customizations.
// Preserves general.secrets_encryption_key, explicit auth.type: null (disabled
// authentication), provider credentials, enabled_providers, and custom
// general.trusted_proxy.
export function mergeBazarrConfig(
  existingYaml: string,
  opts: BazarrConfigOptions,
  mergeOpts: MergeBazarrConfigOptions = {},
): string {
  const parsed = YAML.parse(existingYaml);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("existing Bazarr config.yaml is not a YAML mapping");
  }
  const doc = parsed as Record<string, unknown>;

  const auth = asRecord(doc.auth);
  if (mergeOpts.forceApiKey || !auth.apikey) {
    auth.apikey = opts.bazarrApiKey;
  }
  // Distinguish missing property from explicit null: Bazarr+ treats auth.type:
  // null (None) as intentionally disabled authentication, which must be kept.
  const hasExplicitType = Object.prototype.hasOwnProperty.call(auth, "type");
  if (!hasExplicitType) {
    auth.type = "form";
  }
  const authDisabled = auth.type === null || auth.type === "";
  if (!authDisabled) {
    if (mergeOpts.syncCredentials || !auth.username) {
      auth.username = opts.username;
    }
    if (mergeOpts.syncCredentials || !auth.password) {
      auth.password = opts.passwordHash;
    }
  }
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
