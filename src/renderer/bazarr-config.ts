import { createDecipheriv, createHash, createHmac, timingSafeEqual } from "node:crypto";
import YAML, { Scalar, isScalar, visit } from "yaml";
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
  // When recreating a missing/empty config.yaml over an existing Bazarr+
  // database, render `enabled_providers: []` so Bazarr+ startup seeding does
  // not silently re-enable disabled providers or resurrect removed ones.
  emptyEnabledProviders?: boolean;
  // Initial auth.session_generation value (defaults to 0 on brand-new installs;
  // set to a monotonic positive integer when recreating a missing/empty
  // config.yaml over an existing install so revoked cookies cannot be revived).
  sessionGeneration?: number;
}

export interface MergeBazarrConfigOptions {
  // Force-write auth.apikey (used only when an undecryptable ciphertext must be
  // replaced with a newly minted key, never to resurrect a revoked key).
  forceApiKey?: boolean;
  // Sync auth.username and auth.password when auth is enabled (non-null) so an
  // admin password rotation during reconfigure keeps Bazarr+ in sync with
  // admin.txt. Never re-enables explicitly disabled auth (auth.type === null).
  syncCredentials?: boolean;
}

// Bazarr+ 2.8+ encrypts stored secrets in config.yaml with a versioned prefix
// (e.g. "enc:v1:..."). Those ciphertexts cannot be used directly as X-API-KEY.
const ENCRYPTED_SECRET_RE = /^enc:v\d+:/;
const FERNET_PREFIX = "enc:v1:";
const URLSAFE_B64_RE = /^[A-Za-z0-9_-]+=*$/;

export function isEncryptedBazarrSecret(value: unknown): boolean {
  return typeof value === "string" && ENCRYPTED_SECRET_RE.test(value.trim());
}

// Decrypt a Bazarr+ 2.8+ Fernet secret ("enc:v1:<urlsafe-b64 token>") using
// general.secrets_encryption_key, matching bazarr/secret_store/crypto.py:
//   derived_key = sha256(master_key.utf8)
//   signing_key = derived_key[0:16]
//   encryption_key = derived_key[16:32]
//   token = version(0x80, 1B) || timestamp(8B) || iv(16B) || aes128cbc_ct(>=16B) || hmac_sha256(32B)
// Returns undefined on any verification/decryption failure (tampered token,
// wrong master key, or legacy URLSafeSerializer payload).
export function decryptBazarrFernetSecret(
  value: string,
  masterKey: string,
): string | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith(FERNET_PREFIX) || !masterKey) return undefined;
  const tokenText = trimmed.slice(FERNET_PREFIX.length);
  if (!tokenText || !URLSAFE_B64_RE.test(tokenText)) return undefined;

  try {
    const stdB64 = tokenText.replace(/-/g, "+").replace(/_/g, "/");
    if (stdB64.length % 4 === 1) return undefined;
    const padded = stdB64 + "=".repeat((4 - (stdB64.length % 4)) % 4);
    const raw = Buffer.from(padded, "base64");
    if (raw.toString("base64") !== padded) return undefined;
    // Minimum Fernet token: 1 (ver) + 8 (ts) + 16 (iv) + 16 (1 AES block) + 32 (HMAC) = 73 bytes.
    if (raw.length < 73 || raw[0] !== 0x80) return undefined;

    const ciphertextLen = raw.length - 25 - 32;
    if (ciphertextLen <= 0 || ciphertextLen % 16 !== 0) return undefined;

    const derived = createHash("sha256").update(masterKey, "utf-8").digest();
    const signingKey = derived.subarray(0, 16);
    const encryptionKey = derived.subarray(16, 32);

    const signedPart = raw.subarray(0, raw.length - 32);
    const mac = raw.subarray(raw.length - 32);
    const expectedMac = createHmac("sha256", signingKey).update(signedPart).digest();
    if (mac.length !== expectedMac.length || !timingSafeEqual(mac, expectedMac)) {
      return undefined;
    }

    const iv = raw.subarray(9, 25);
    const ciphertext = raw.subarray(25, raw.length - 32);
    const decipher = createDecipheriv("aes-128-cbc", encryptionKey, iv);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
      .toString("utf-8")
      .trim();
    if (!plaintext || isEncryptedBazarrSecret(plaintext)) return undefined;
    return plaintext;
  } catch {
    return undefined;
  }
}

const YAML_UNSAFE_CTRL_RE = /[\x7f-\x9f\u2028\u2029\ufffe\uffff]/g;
const YAML_UNSAFE_CTRL_TEST_RE = /[\x7f-\x9f\u2028\u2029\ufffe\uffff]/;

function escapeYamlUnsafeControls(text: string): string {
  return text.replace(
    YAML_UNSAFE_CTRL_RE,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

// Always emit a double-quoted YAML 1.1 / 1.2 string scalar, escaping DEL, C1,
// line separators, and noncharacters as \uXXXX. Bazarr+ loads config.yaml with
// Dynaconf 3.2.13 (ruamel safe_load, YAML 1.1), which would otherwise resolve
// unquoted dates (2026-12-21), timestamps, underscore ints (1_000), binary ints
// (0b101), or merge keys (=) into non-strings or raise ReaderError/ConstructorError.
export function formatYamlStringScalar(value: string): string {
  return escapeYamlUnsafeControls(JSON.stringify(value));
}

export function renderBazarrConfig(opts: BazarrConfigOptions): string {
  const sessionGeneration =
    typeof opts.sessionGeneration === "number" &&
    Number.isInteger(opts.sessionGeneration) &&
    opts.sessionGeneration >= 0
      ? opts.sessionGeneration
      : 0;
  return renderFile("bazarr-config.yaml.hbs", {
    ...opts,
    sessionGeneration,
    username: formatYamlStringScalar(opts.username),
    passwordHash: formatYamlStringScalar(opts.passwordHash),
    bazarrApiKey: formatYamlStringScalar(opts.bazarrApiKey),
    flaskSecretKey: formatYamlStringScalar(opts.flaskSecretKey),
    sonarrApiKey: formatYamlStringScalar(opts.sonarrApiKey),
    radarrApiKey: formatYamlStringScalar(opts.radarrApiKey),
  });
}

/**
 * Returns true if `yamlText` is an empty, whitespace-only, or comment-only YAML
 * document. Bazarr+ itself treats zero-byte config.yaml as fresh
 * (bazarr/app/config.py:2124); the installer intentionally also treats
 * whitespace/comment-only YAML documents as empty. Explicit `null`, scalars,
 * sequences, and syntax errors return false so malformed nonempty configs are
 * still rejected.
 */
export function isEmptyBazarrYaml(yamlText: string): boolean {
  if (yamlText.length === 0) return true;
  const doc = YAML.parseDocument(yamlText);
  return doc.errors.length === 0 && doc.contents === null;
}

/**
 * Validate that an existing Bazarr+ config.yaml is a readable YAML mapping with
 * an explicit `auth.type` (`"form"`, `"basic"`, or deliberate `null`).
 * Bazarr+ defaults missing `auth.type` to `None` (unauthenticated UI with API
 * key exposed), so incomplete or malformed configs must not be deployed blindly.
 */
export function validateBazarrAuthConfig(
  yamlText: string,
): { ok: true } | { ok: false; reason: string } {
  if (isEmptyBazarrYaml(yamlText)) {
    return { ok: false, reason: "config.yaml is empty" };
  }
  let parsed: unknown;
  try {
    parsed = YAML.parse(yamlText);
  } catch {
    return { ok: false, reason: "config.yaml is not valid YAML" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "config.yaml is not a YAML mapping" };
  }
  const auth = (parsed as Record<string, unknown>).auth;
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) {
    return { ok: false, reason: "config.yaml is missing the auth section" };
  }
  if (!Object.prototype.hasOwnProperty.call(auth, "type")) {
    return { ok: false, reason: "config.yaml is missing an explicit auth.type" };
  }
  const authType = (auth as Record<string, unknown>).type;
  if (authType !== "form" && authType !== "basic" && authType !== null) {
    return {
      ok: false,
      reason: `config.yaml has invalid auth.type (${JSON.stringify(authType)})`,
    };
  }
  return { ok: true };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// Read auth.apikey from an existing Bazarr+ config.yaml. Supports both
// plaintext keys and Bazarr+ 2.8+ Fernet-encrypted keys ("enc:v1:...") when
// general.secrets_encryption_key is present. Never returns raw ciphertext.
export function readExistingBazarrApiKey(existingYaml: string): string | undefined {
  try {
    const parsed = YAML.parse(existingYaml) as {
      auth?: { apikey?: unknown };
      general?: { secrets_encryption_key?: unknown };
    } | null;
    const key = parsed?.auth?.apikey;
    if (typeof key !== "string") return undefined;
    const trimmed = key.trim();
    if (!trimmed) return undefined;
    if (!isEncryptedBazarrSecret(trimmed)) {
      return trimmed;
    }
    const masterKey = parsed?.general?.secrets_encryption_key;
    if (typeof masterKey !== "string" || !masterKey.trim()) {
      return undefined;
    }
    return decryptBazarrFernetSecret(trimmed, masterKey);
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

// Valid plaintext Flask secret: a non-empty, non-whitespace string (not an
// enc:v1: ciphertext). Bazarr+ stores general.flask_secret_key under
// SYSTEM_SECRETS (unencrypted at rest) and passes the configured string
// directly to Flask SECRET_KEY and Distribution Hub HMAC hashing, so valid
// plaintext values must be preserved byte-for-byte without trimming.
export function isValidBazarrFlaskSecret(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !isEncryptedBazarrSecret(value)
  );
}

// Read general.flask_secret_key from an existing Bazarr+ config.yaml.
// Preserves valid plaintext strings byte-for-byte (matching Bazarr+'s
// unencrypted SYSTEM_SECRETS contract). Defensively decrypts enc:v1:... values
// if general.secrets_encryption_key is present, and returns undefined for
// malformed/blank/non-string or undecryptable values so callers and
// mergeBazarrConfig resolve the exact same fallback secret.
export function readExistingBazarrFlaskSecret(existingYaml: string): string | undefined {
  try {
    const parsed = YAML.parse(existingYaml) as {
      general?: { flask_secret_key?: unknown; secrets_encryption_key?: unknown };
    } | null;
    const rawSecret = parsed?.general?.flask_secret_key;
    if (typeof rawSecret !== "string" || rawSecret.trim().length === 0) return undefined;
    if (!isEncryptedBazarrSecret(rawSecret)) {
      return rawSecret;
    }
    const masterKey = parsed?.general?.secrets_encryption_key;
    if (typeof masterKey !== "string" || !masterKey.trim()) {
      return undefined;
    }
    return decryptBazarrFernetSecret(rawSecret, masterKey);
  } catch {
    return undefined;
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
  // Preserve valid explicit auth.type ("form", "basic", or deliberate null).
  // Normalize missing or invalid values (e.g. "", "Form", "bogus", booleans)
  // to "form" so Bazarr+ does not reset invalid validators to None at boot.
  // Match Bazarr+'s _auth_identity() = (type, username, password) contract
  // (bazarr/app/config.py:882-894, 4486-4488, 5135-5154): whenever login
  // identity changes, advance auth.session_generation so previously signed
  // Flask session cookies are revoked on reload. Note: reconfigure passes
  // syncCredentials: true with a freshly salted PBKDF2 hash, which advances
  // session_generation (matching re-saving a password in Bazarr+); callers with
  // syncCredentials: false or auth.type: null leave session_generation unchanged.
  const prevAuthType = auth.type;
  const prevAuthUsername = auth.username;
  const prevAuthPassword = auth.password;
  const isValidAuthType =
    auth.type === "form" || auth.type === "basic" || auth.type === null;
  if (!isValidAuthType) {
    auth.type = "form";
  }
  const authDisabled = auth.type === null;
  if (!authDisabled) {
    if (mergeOpts.syncCredentials || !auth.username) {
      auth.username = opts.username;
    }
    if (mergeOpts.syncCredentials || !auth.password) {
      auth.password = opts.passwordHash;
    }
  }
  const loginChanged =
    prevAuthType !== auth.type ||
    prevAuthUsername !== auth.username ||
    prevAuthPassword !== auth.password;
  if (loginChanged) {
    const rawGen = auth.session_generation;
    const prevGen =
      typeof rawGen === "number" && Number.isInteger(rawGen) && rawGen >= 0
        ? rawGen
        : 0;
    auth.session_generation = prevGen + 1;
  }
  doc.auth = auth;

  const general = asRecord(doc.general);
  if (!isValidBazarrFlaskSecret(general.flask_secret_key)) {
    general.flask_secret_key = opts.flaskSecretKey;
  }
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

  const outDoc = new YAML.Document(doc);
  const quotedPaths: string[][] = [
    ["auth", "apikey"],
    ["auth", "username"],
    ["auth", "password"],
    ["general", "flask_secret_key"],
    ["general", "secrets_encryption_key"],
    ["sonarr", "apikey"],
    ["radarr", "apikey"],
  ];
  for (const path of quotedPaths) {
    const node = outDoc.getIn(path, true);
    if (isScalar(node) && typeof node.value === "string") {
      node.type = Scalar.QUOTE_DOUBLE;
    }
  }
  visit(outDoc, {
    Scalar(_key, node) {
      if (typeof node.value === "string" && YAML_UNSAFE_CTRL_TEST_RE.test(node.value)) {
        node.type = Scalar.QUOTE_DOUBLE;
      }
    },
  });
  return escapeYamlUnsafeControls(outDoc.toString({ lineWidth: 0 }));
}
