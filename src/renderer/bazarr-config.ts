import { createDecipheriv, createHash, createHmac, timingSafeEqual } from "node:crypto";
import YAML, {
  Pair,
  Scalar,
  YAMLMap,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  visit,
} from "yaml";
import { verifyBazarrPbkdf2Hash } from "../auth/hash.js";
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
  // Initial auth.type when rendering a fresh or recreated config.yaml
  // (defaults to "form"; callers recovering a pending "basic" or deliberate
  // null expectation pass it explicitly so recreated configs preserve it).
  authType?: "form" | "basic" | null;
  // Initial auth.session_generation value (defaults to 0 on brand-new installs;
  // set to a positive integer when recreating a missing/empty config.yaml over
  // an existing install so revoked cookies cannot be revived).
  sessionGeneration?: number;
}

export interface MergeBazarrConfigOptions {
  // Force-write auth.apikey (used only when an undecryptable ciphertext must be
  // replaced with a newly minted key, never to resurrect a revoked key).
  forceApiKey?: boolean;
  // Sync auth.username and auth.password when auth is enabled (non-null) so an
  // admin password rotation during reconfigure keeps Bazarr+ in sync with
  // admin.txt. Never re-enables explicitly disabled auth (auth.type === null)
  // unless forceAuthType is set during resume/recovery.
  syncCredentials?: boolean;
  forceAuthType?: "form" | "basic";
}

// Bazarr+ 2.8+ encrypts stored secrets in config.yaml with exact prefix
// "enc:v1:" (bazarr/secret_store/crypto.py).
const FERNET_PREFIX = "enc:v1:";
const URLSAFE_B64_RE = /^[A-Za-z0-9_-]+=*$/;

export function isEncryptedBazarrSecret(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(FERNET_PREFIX);
}

// Decrypt a Bazarr+ 2.8+ Fernet secret ("enc:v1:<urlsafe-b64 token>") using
// general.secrets_encryption_key, matching bazarr/secret_store/crypto.py:
//   derived_key = sha256(master_key.utf8)
//   signing_key = derived_key[0:16]
//   encryption_key = derived_key[16:32]
//   token = version(0x80, 1B) || timestamp(8B) || iv(16B) || aes128cbc_ct(>=16B) || hmac_sha256(32B)
// Returns undefined on any verification/decryption failure.
export function decryptBazarrFernetSecret(
  value: string,
  masterKey: string,
): string | undefined {
  if (!value.startsWith(FERNET_PREFIX) || !masterKey) return undefined;
  const tokenText = value.slice(FERNET_PREFIX.length);
  if (!tokenText || !URLSAFE_B64_RE.test(tokenText)) return undefined;

  try {
    const stdB64 = tokenText.replace(/-/g, "+").replace(/_/g, "/");
    if (stdB64.length % 4 === 1) return undefined;
    const padded = stdB64 + "=".repeat((4 - (stdB64.length % 4)) % 4);
    const raw = Buffer.from(padded, "base64");
    if (raw.toString("base64") !== padded) return undefined;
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
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      "utf-8",
    );
    if (plaintext.length === 0 || isEncryptedBazarrSecret(plaintext)) return undefined;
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

// Always emit a double-quoted YAML string scalar, escaping DEL, C1, line
// separators, and noncharacters so YAML loaders never misparse strings as
// booleans, dates, or numbers.
export function formatYamlStringScalar(value: string): string {
  return escapeYamlUnsafeControls(JSON.stringify(value));
}

export function renderBazarrConfig(opts: BazarrConfigOptions): string {
  const sessionGeneration =
    typeof opts.sessionGeneration === "number" &&
    Number.isSafeInteger(opts.sessionGeneration) &&
    opts.sessionGeneration >= 0
      ? String(opts.sessionGeneration)
      : "0";
  const resolvedAuthType = opts.authType === undefined ? "form" : opts.authType;
  return renderFile("bazarr-config.yaml.hbs", {
    ...opts,
    authType: resolvedAuthType === null ? "null" : resolvedAuthType,
    authEnabled: resolvedAuthType !== null,
    sessionGeneration,
    username: formatYamlStringScalar(opts.username),
    passwordHash: formatYamlStringScalar(opts.passwordHash),
    bazarrApiKey: formatYamlStringScalar(opts.bazarrApiKey),
    flaskSecretKey: formatYamlStringScalar(opts.flaskSecretKey),
    sonarrApiKey: formatYamlStringScalar(opts.sonarrApiKey),
    radarrApiKey: formatYamlStringScalar(opts.radarrApiKey),
  });
}

// Returns true if `yamlText` is empty, whitespace-only, or comment-only.
// Explicit `null`, scalars, sequences, and syntax errors return false.
export function isEmptyBazarrYaml(yamlText: string): boolean {
  if (yamlText.length === 0) return true;
  const doc = YAML.parseDocument(yamlText);
  return doc.errors.length === 0 && doc.contents === null;
}

// Converter prefixes in Bazarr+'s Dynaconf 3.2.13 (`dynaconf.utils.parse_conf.converters`).
const DYNACONF_CONVERTER_PREFIXES = [
  "@bool",
  "@comment",
  "@del",
  "@empty",
  "@float",
  "@format",
  "@get",
  "@insert",
  "@int",
  "@jinja",
  "@json",
  "@merge",
  "@merge_unique",
  "@none",
  "@note",
  "@null",
  "@reset",
  "@str",
] as const;

export function isDynaconfConverterDirective(value: string): boolean {
  return DYNACONF_CONVERTER_PREFIXES.some((prefix) => value.startsWith(prefix));
}

const BAZARR_MANAGED_SECTIONS = new Set(["auth", "general", "sonarr", "radarr"]);

function parseYamlDoc(yamlText: string): YAML.Document {
  return YAML.parseDocument(yamlText, { version: "1.1", uniqueKeys: true });
}

function isPlainYamlMap(node: unknown): node is YAMLMap {
  return isMap(node) && node.tag !== "tag:yaml.org,2002:set";
}

function resolveNode(doc: YAML.Document, node: unknown): unknown {
  let cur = node;
  const seen = new Set<unknown>();
  while (isAlias(cur) && !seen.has(cur)) {
    seen.add(cur);
    cur = cur.resolve(doc);
  }
  return cur;
}

function isMergeKey(key: unknown): boolean {
  return (
    isScalar(key) &&
    ((typeof key.value === "symbol" && key.source === "<<") ||
      (key.value === "<<" &&
        (!key.tag || key.tag === "tag:yaml.org,2002:merge") &&
        key.type !== Scalar.QUOTE_SINGLE &&
        key.type !== Scalar.QUOTE_DOUBLE))
  );
}

function getKeyName(key: unknown): string | undefined {
  return isScalar(key) && typeof key.value === "string" ? key.value : undefined;
}

function getMapEntry(doc: YAML.Document, map: YAMLMap, keyName: string): unknown {
  for (const pair of map.items) {
    if (!isMergeKey(pair.key) && getKeyName(pair.key) === keyName) {
      return resolveNode(doc, pair.value);
    }
  }
  // Fall back to YAML `<<:` merge keys if present.
  for (const pair of map.items) {
    if (!isMergeKey(pair.key)) continue;
    const src = resolveNode(doc, pair.value);
    const sources = isPlainYamlMap(src)
      ? [src]
      : isSeq(src)
        ? src.items.map((item) => resolveNode(doc, item)).filter(isPlainYamlMap)
        : [];
    for (const s of sources) {
      const found = getMapEntry(doc, s, keyName);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function getSection(doc: YAML.Document, name: string): YAMLMap | undefined {
  if (!isPlainYamlMap(doc.contents)) return undefined;
  const sec = getMapEntry(doc, doc.contents, name);
  return isPlainYamlMap(sec) ? sec : undefined;
}

function getScalarValue(doc: YAML.Document, section: YAMLMap | undefined, key: string): unknown {
  if (!section) return undefined;
  const node = getMapEntry(doc, section, key);
  if (node === undefined) return undefined;
  return isScalar(node) ? node.value : node;
}

function getStringField(doc: YAML.Document, section: YAMLMap | undefined, key: string): string | undefined {
  const val = getScalarValue(doc, section, key);
  return typeof val === "string" ? val : undefined;
}

function parseNonNegativeSafeInt(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isSafeInteger(val) && val >= 0) {
    return val;
  }
  if (typeof val === "string" && /^\d+$/.test(val)) {
    const n = Number(val);
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  }
  return undefined;
}

function findConflictingSectionsInDoc(doc: YAML.Document): string[] {
  if (!isPlainYamlMap(doc.contents)) return [];
  const conflicts: string[] = [];
  for (const pair of doc.contents.items) {
    const key = getKeyName(pair.key);
    if (!key) continue;
    const rootSegment = key.replaceAll("__", ".").split(".", 1)[0].trim().toLowerCase();
    if (BAZARR_MANAGED_SECTIONS.has(rootSegment) && key !== rootSegment) {
      conflicts.push(key);
    }
  }
  return conflicts.sort();
}

export function findConflictingBazarrSections(existingYaml: string): string[] {
  try {
    const doc = parseYamlDoc(existingYaml);
    if (doc.errors.length > 0) return [];
    return findConflictingSectionsInDoc(doc);
  } catch {
    return [];
  }
}

export function validateBazarrYamlForDynaconf(
  yamlText: string,
): { ok: true } | { ok: false; reason: string } {
  const doc = parseYamlDoc(yamlText);
  if (doc.errors.length > 0) {
    // Emit only the error code, never doc.errors[0].message, which includes
    // surrounding config.yaml source lines that can contain credentials.
    return {
      ok: false,
      reason: `config.yaml has invalid YAML syntax (${doc.errors[0].code})`,
    };
  }
  if (!isPlainYamlMap(doc.contents)) {
    return { ok: false, reason: "config.yaml root is not a YAML mapping" };
  }
  const conflicts = findConflictingSectionsInDoc(doc);
  if (conflicts.length > 0) {
    return {
      ok: false,
      reason: `conflicting top-level key(s): ${conflicts.join(", ")}`,
    };
  }
  const general = getSection(doc, "general");
  const rawMaster = getScalarValue(doc, general, "secrets_encryption_key");
  if (
    rawMaster !== undefined &&
    rawMaster !== null &&
    (typeof rawMaster !== "string" || isDynaconfConverterDirective(rawMaster))
  ) {
    return {
      ok: false,
      reason: "general.secrets_encryption_key is invalid",
    };
  }
  return { ok: true };
}

function resolveAuthTypeFromValue(val: unknown): "form" | "basic" | null | undefined {
  if (val === "form" || val === "basic" || val === null) return val;
  return undefined;
}

export function validateBazarrAuthConfig(
  yamlText: string,
): { ok: true; authType: "form" | "basic" | null } | { ok: false; reason: string } {
  if (isEmptyBazarrYaml(yamlText)) {
    return { ok: false, reason: "config.yaml is empty" };
  }
  const syntax = validateBazarrYamlForDynaconf(yamlText);
  if (!syntax.ok) return syntax;

  const doc = parseYamlDoc(yamlText);
  const auth = getSection(doc, "auth");
  if (!auth) {
    return { ok: false, reason: "missing auth section" };
  }
  const rawType = getScalarValue(doc, auth, "type");
  const authType = resolveAuthTypeFromValue(rawType);
  if (authType === undefined) {
    return {
      ok: false,
      reason: `invalid auth.type (must be "form", "basic", or null; got ${JSON.stringify(rawType)})`,
    };
  }
  if (authType !== null) {
    const rawUser = getScalarValue(doc, auth, "username");
    if (rawUser !== undefined && rawUser !== null) {
      if (typeof rawUser !== "string") {
        return { ok: false, reason: "auth.username is invalid while auth is enabled" };
      }
      if (isDynaconfConverterDirective(rawUser)) {
        return {
          ok: false,
          reason:
            "auth.username starts with a Dynaconf conversion directive that Bazarr+ cannot load literally",
        };
      }
    }
    const rawPass = getScalarValue(doc, auth, "password");
    if (rawPass !== undefined && rawPass !== null) {
      if (typeof rawPass !== "string") {
        return { ok: false, reason: "auth.password is invalid while auth is enabled" };
      }
      if (!isEncryptedBazarrSecret(rawPass) && isDynaconfConverterDirective(rawPass)) {
        return {
          ok: false,
          reason:
            "auth.password starts with a Dynaconf conversion directive that Bazarr+ cannot load literally",
        };
      }
    }
  }
  return { ok: true, authType };
}

function decryptIfNeeded(doc: YAML.Document, value: string): string | undefined {
  if (!isEncryptedBazarrSecret(value)) return value;
  const general = getSection(doc, "general");
  const master = getStringField(doc, general, "secrets_encryption_key");
  if (!master || !master.trim()) return undefined;
  return decryptBazarrFernetSecret(value, master);
}

// Read auth.apikey from an existing Bazarr+ config.yaml. Supports both
// plaintext keys and Bazarr+ 2.8+ Fernet-encrypted keys ("enc:v1:...").
// Never returns raw ciphertext.
export function readExistingBazarrApiKey(existingYaml: string): string | undefined {
  try {
    const doc = parseYamlDoc(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) return undefined;
    const rawKey = getStringField(doc, getSection(doc, "auth"), "apikey");
    if (!rawKey || rawKey.trim().length === 0) return undefined;
    const resolved = decryptIfNeeded(doc, rawKey);
    return resolved !== undefined && resolved.trim().length > 0 ? resolved : undefined;
  } catch {
    return undefined;
  }
}

// HTTP/1.1 field-value safety for X-API-KEY: visible ASCII (0x21..0x7E) or
// internal ASCII spaces only, verified against runtime Fetch Headers.
export function isHttpHeaderSafeBazarrApiKey(value: string): boolean {
  if (value.length === 0 || value !== value.trim()) return false;
  if (!/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value)) return false;
  try {
    const h = new Headers();
    h.set("X-API-KEY", value);
    return h.get("X-API-KEY") === value;
  } catch {
    return false;
  }
}

export function validateExistingBazarrApiKeyForHttp(
  existingYaml: string,
): { ok: true } | { ok: false; reason: string } {
  try {
    const doc = parseYamlDoc(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) return { ok: true };
    const auth = getSection(doc, "auth");
    if (!auth) return { ok: true };
    const rawVal = getScalarValue(doc, auth, "apikey");
    if (rawVal === undefined || rawVal === null) return { ok: true };
    if (typeof rawVal !== "string") {
      return { ok: false, reason: "auth.apikey is not a string" };
    }
    if (!isEncryptedBazarrSecret(rawVal)) {
      if (isDynaconfConverterDirective(rawVal)) {
        return {
          ok: false,
          reason:
            "auth.apikey starts with a Dynaconf conversion directive that Bazarr+ cannot load literally",
        };
      }
      if (!isHttpHeaderSafeBazarrApiKey(rawVal)) {
        return {
          ok: false,
          reason:
            "auth.apikey is empty or contains whitespace, control, or non-ASCII characters",
        };
      }
      return { ok: true };
    }
    const decrypted = decryptIfNeeded(doc, rawVal);
    if (decrypted !== undefined && !isHttpHeaderSafeBazarrApiKey(decrypted)) {
      return {
        ok: false,
        reason: "decrypted auth.apikey contains whitespace, control, or non-ASCII characters",
      };
    }
    return { ok: true };
  } catch {
    return { ok: true };
  }
}

export function hasEncryptedBazarrApiKey(existingYaml: string): boolean {
  try {
    const doc = parseYamlDoc(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) return false;
    const rawKey = getStringField(doc, getSection(doc, "auth"), "apikey");
    return rawKey !== undefined && isEncryptedBazarrSecret(rawKey);
  } catch {
    return false;
  }
}

export function isValidBazarrFlaskSecret(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !isEncryptedBazarrSecret(value) &&
    !isDynaconfConverterDirective(value)
  );
}

export function readExistingBazarrFlaskSecret(existingYaml: string): string | undefined {
  try {
    const doc = parseYamlDoc(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) return undefined;
    const rawSecret = getStringField(doc, getSection(doc, "general"), "flask_secret_key");
    if (!rawSecret || rawSecret.trim().length === 0) return undefined;
    const resolved = decryptIfNeeded(doc, rawSecret);
    return isValidBazarrFlaskSecret(resolved) ? resolved : undefined;
  } catch {
    return undefined;
  }
}

export function readExistingBazarrSessionGeneration(existingYaml: string): number | undefined {
  try {
    const doc = parseYamlDoc(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) return undefined;
    return parseNonNegativeSafeInt(getScalarValue(doc, getSection(doc, "auth"), "session_generation"));
  } catch {
    return undefined;
  }
}

export function readExistingBazarrAuthType(
  existingYaml: string,
): "form" | "basic" | null | undefined {
  try {
    const doc = parseYamlDoc(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) return undefined;
    return resolveAuthTypeFromValue(getScalarValue(doc, getSection(doc, "auth"), "type"));
  } catch {
    return undefined;
  }
}

function readPlaintextOrDecryptedAuth(existingYaml: string): {
  authType?: "form" | "basic" | null;
  username?: string;
  password?: string;
} {
  try {
    const doc = parseYamlDoc(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) return {};
    const auth = getSection(doc, "auth");
    if (!auth) return {};
    const authType = resolveAuthTypeFromValue(getScalarValue(doc, auth, "type"));
    const rawUser = getStringField(doc, auth, "username");
    const rawPass = getStringField(doc, auth, "password");
    return {
      authType,
      username: rawUser !== undefined ? decryptIfNeeded(doc, rawUser) : undefined,
      password: rawPass !== undefined ? decryptIfNeeded(doc, rawPass) : undefined,
    };
  } catch {
    return {};
  }
}

export function bazarrConfigMatchesPasswordHash(
  existingYaml: string,
  expectedHash: string,
  expectedAuthType?: "form" | "basic" | null,
  expectedUsername?: string,
): boolean {
  const { authType, username, password } = readPlaintextOrDecryptedAuth(existingYaml);
  if (authType === undefined) return false;
  if (expectedAuthType !== undefined && authType !== expectedAuthType) return false;
  if (authType === null) return true;
  if (expectedUsername !== undefined && username !== expectedUsername) return false;
  return password === expectedHash;
}

export function bazarrConfigMatchesAdminPassword(
  existingYaml: string,
  plaintextPassword: string,
  expectedUsername?: string,
  expectedAuthType?: "form" | "basic" | null,
): boolean {
  const { authType, username, password } = readPlaintextOrDecryptedAuth(existingYaml);
  if (authType === undefined) return false;
  if (expectedAuthType !== undefined && authType !== expectedAuthType) return false;
  if (authType === null) return true;
  if (expectedUsername !== undefined && username !== expectedUsername) return false;
  if (!password) return false;
  return verifyBazarrPbkdf2Hash(plaintextPassword, password);
}

function cloneDetached(doc: YAML.Document, node: unknown): unknown {
  const resolved = resolveNode(doc, node);
  const cloned =
    resolved && typeof (resolved as { clone?: () => unknown }).clone === "function"
      ? (resolved as { clone: () => unknown }).clone()
      : doc.createNode(resolved);
  visit(cloned as Parameters<typeof visit>[0], (_key, n) => {
    if (n && typeof n === "object" && "anchor" in n) {
      delete (n as { anchor?: string }).anchor;
    }
  });
  return cloned;
}

// Expand any `<<:` merge keys directly inside `map` so editing a section never
// duplicates or drops inherited keys.
function flattenMergeKeys(doc: YAML.Document, map: YAMLMap): void {
  const mergeIdx = map.items.findIndex((p) => isMergeKey(p.key));
  if (mergeIdx === -1) return;
  const existingKeys = new Set<string>();
  for (const p of map.items) {
    const k = getKeyName(p.key);
    if (k !== undefined && !isMergeKey(p.key)) existingKeys.add(k);
  }
  const nextItems: Pair[] = [];
  for (const pair of map.items) {
    if (!isMergeKey(pair.key)) {
      nextItems.push(pair);
      continue;
    }
    const src = resolveNode(doc, pair.value);
    const sources = isPlainYamlMap(src)
      ? [src]
      : isSeq(src)
        ? src.items.map((item) => resolveNode(doc, item)).filter(isPlainYamlMap)
        : [];
    for (const s of sources) {
      for (const sp of s.items) {
        const k = getKeyName(sp.key);
        if (k === undefined || existingKeys.has(k)) continue;
        existingKeys.add(k);
        nextItems.push(new Pair(new Scalar(k), cloneDetached(doc, sp.value)));
      }
    }
  }
  map.items = nextItems;
}

// Merge installer-managed keys into an existing Bazarr+ config.yaml while
// preserving general.secrets_encryption_key, explicit auth.type: null,
// provider credentials, enabled_providers, and user comments/settings.
export function mergeBazarrConfig(
  existingYaml: string,
  opts: BazarrConfigOptions,
  mergeOpts: MergeBazarrConfigOptions = {},
): string {
  const syntax = validateBazarrYamlForDynaconf(existingYaml);
  if (!syntax.ok) {
    throw new Error(`existing Bazarr ${syntax.reason}`);
  }
  const outDoc = parseYamlDoc(existingYaml);
  if (!isPlainYamlMap(outDoc.contents)) {
    throw new Error("existing Bazarr config.yaml is not a YAML mapping");
  }
  const rootMap = outDoc.contents;
  flattenMergeKeys(outDoc, rootMap);

  const findPair = (map: YAMLMap, keyName: string): Pair | undefined =>
    map.items.find((p) => !isMergeKey(p.key) && getKeyName(p.key) === keyName);

  const ensureSection = (name: string): YAMLMap => {
    const pair = findPair(rootMap, name);
    const val = pair ? resolveNode(outDoc, pair.value) : undefined;
    if (isPlainYamlMap(val)) {
      // Clone detached (stripping anchors) if aliased so editing one section
      // never mutates another or emits duplicate YAML anchors.
      const target = isAlias(pair!.value) ? (cloneDetached(outDoc, val) as YAMLMap) : val;
      if (isAlias(pair!.value)) pair!.value = target;
      flattenMergeKeys(outDoc, target);
      return target;
    }
    const fresh = new YAMLMap();
    if (pair) {
      pair.value = fresh;
    } else {
      rootMap.items.push(new Pair(new Scalar(name), fresh));
    }
    return fresh;
  };
  // Materialize all target sections upfront before mutating any of them so
  // shared aliases (e.g. `sonarr: *arr`, `radarr: *arr`) clone pre-edit data.
  const authMap = ensureSection("auth");
  const generalMap = ensureSection("general");
  const sonarrMap = opts.sonarrApiKey ? ensureSection("sonarr") : undefined;
  const radarrMap = opts.radarrApiKey ? ensureSection("radarr") : undefined;

  const quotedPaths = new Set([
    "auth.apikey",
    "auth.username",
    "auth.password",
    "general.flask_secret_key",
    "general.secrets_encryption_key",
    "sonarr.apikey",
    "radarr.apikey",
  ]);

  const setField = (sectionName: string, secMap: YAMLMap, key: string, value: unknown): void => {
    const scalar = new Scalar(value);
    if (typeof value === "string" && quotedPaths.has(`${sectionName}.${key}`)) {
      scalar.type = Scalar.QUOTE_DOUBLE;
    }
    const pair = findPair(secMap, key);
    if (pair) {
      if (isScalar(pair.value)) {
        scalar.comment = pair.value.comment;
        scalar.commentBefore = pair.value.commentBefore;
      }
      pair.value = scalar;
    } else {
      secMap.items.push(new Pair(new Scalar(key), scalar));
    }
  };

  const getValidString = (secMap: YAMLMap, key: string): string | undefined => {
    const val = getStringField(outDoc, secMap, key);
    if (val === undefined) return undefined;
    if (!isEncryptedBazarrSecret(val) && isDynaconfConverterDirective(val)) return undefined;
    return val;
  };

  const isNonEmptyString = (secMap: YAMLMap, key: string): boolean => {
    const val = getValidString(secMap, key);
    return val !== undefined && val.trim().length > 0;
  };

  const isValidPort = (secMap: YAMLMap, key: string): boolean => {
    const port = parseNonNegativeSafeInt(getScalarValue(outDoc, secMap, key));
    return port !== undefined && port >= 1 && port <= 65535;
  };

  // Auth section
  if (mergeOpts.forceApiKey || !isNonEmptyString(authMap, "apikey")) {
    setField("auth", authMap, "apikey", opts.bazarrApiKey);
  }

  const prevAuthType = resolveAuthTypeFromValue(getScalarValue(outDoc, authMap, "type"));
  const prevUsername = getValidString(authMap, "username");
  const prevPassword = getValidString(authMap, "password");

  if (opts.authType === null && (prevAuthType === "form" || prevAuthType === "basic")) {
    throw new Error(
      `Refusing to downgrade existing Bazarr auth.type (${JSON.stringify(prevAuthType)}) to null during config merge`,
    );
  }
  if (mergeOpts.forceAuthType !== undefined) {
    setField("auth", authMap, "type", mergeOpts.forceAuthType);
  } else if (prevAuthType === undefined) {
    setField("auth", authMap, "type", "form");
  }

  const nextAuthType = resolveAuthTypeFromValue(getScalarValue(outDoc, authMap, "type"));
  if (nextAuthType !== null) {
    if (mergeOpts.syncCredentials || !isNonEmptyString(authMap, "username")) {
      setField("auth", authMap, "username", opts.username);
    }
    if (mergeOpts.syncCredentials || !isNonEmptyString(authMap, "password")) {
      setField("auth", authMap, "password", opts.passwordHash);
    }
  }

  const loginChanged =
    prevAuthType !== nextAuthType ||
    prevUsername !== getValidString(authMap, "username") ||
    prevPassword !== getValidString(authMap, "password");
  const prevGen = parseNonNegativeSafeInt(getScalarValue(outDoc, authMap, "session_generation")) ?? 0;
  const requestedGen =
    typeof opts.sessionGeneration === "number" &&
    Number.isSafeInteger(opts.sessionGeneration) &&
    opts.sessionGeneration >= 0
      ? opts.sessionGeneration
      : 0;
  if (loginChanged || requestedGen > prevGen) {
    const nextGen = requestedGen > prevGen ? requestedGen : prevGen + 1;
    setField("auth", authMap, "session_generation", nextGen);
  }

  // General section
  const existingFlask = getStringField(outDoc, generalMap, "flask_secret_key");
  if (!isValidBazarrFlaskSecret(existingFlask)) {
    setField("general", generalMap, "flask_secret_key", opts.flaskSecretKey);
  }
  if (!findPair(generalMap, "setup_complete")) {
    setField("general", generalMap, "setup_complete", true);
  }
  if (!findPair(generalMap, "trusted_proxy")) {
    setField("general", generalMap, "trusted_proxy", "127.0.0.1");
  }

  // Sonarr section
  if (opts.sonarrApiKey && sonarrMap) {
    if (!isNonEmptyString(sonarrMap, "apikey")) {
      setField("sonarr", sonarrMap, "apikey", opts.sonarrApiKey);
    }
    if (!isNonEmptyString(sonarrMap, "ip")) setField("sonarr", sonarrMap, "ip", "sonarr");
    if (!isValidPort(sonarrMap, "port")) setField("sonarr", sonarrMap, "port", 8989);
    if (!findPair(generalMap, "use_sonarr")) setField("general", generalMap, "use_sonarr", true);
  }

  // Radarr section
  if (opts.radarrApiKey && radarrMap) {
    if (!isNonEmptyString(radarrMap, "apikey")) {
      setField("radarr", radarrMap, "apikey", opts.radarrApiKey);
    }
    if (!isNonEmptyString(radarrMap, "ip")) setField("radarr", radarrMap, "ip", "radarr");
    if (!isValidPort(radarrMap, "port")) setField("radarr", radarrMap, "port", 7878);
    if (!findPair(generalMap, "use_radarr")) setField("general", generalMap, "use_radarr", true);
  }

  // Ensure sensitive string scalars are double-quoted.
  for (const path of quotedPaths) {
    const [sec, key] = path.split(".");
    const secPair = findPair(rootMap, sec);
    const secMap = secPair && isPlainYamlMap(secPair.value) ? secPair.value : undefined;
    const pair = secMap ? findPair(secMap, key) : undefined;
    if (pair && isScalar(pair.value) && typeof pair.value.value === "string") {
      pair.value.type = Scalar.QUOTE_DOUBLE;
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
