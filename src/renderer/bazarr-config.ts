import { createDecipheriv, createHash, createHmac, timingSafeEqual } from "node:crypto";
import YAML, {
  Pair,
  Scalar,
  YAMLMap,
  YAMLSeq,
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  visit,
  type ScalarTag,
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
  // set to a monotonic positive integer when recreating a missing/empty
  // config.yaml over an existing install so revoked cookies cannot be revived).
  sessionGeneration?: number | bigint;
}

export interface MergeBazarrConfigOptions {
  // Force-write auth.apikey (used only when an undecryptable ciphertext must be
  // replaced with a newly minted key, never to resurrect a revoked key).
  forceApiKey?: boolean;
  // Sync auth.username and auth.password when auth is enabled (non-null) so an
  // admin password rotation during reconfigure keeps Bazarr+ in sync with
  // admin.txt. Never re-enables explicitly disabled auth (auth.type === null)
  // unless forceAuthType is set during Step 7 resume or Step 10 re-apply.
  // Never accepts `null`: merging must never downgrade enabled auth to null.
  syncCredentials?: boolean;
  forceAuthType?: "form" | "basic";
}

// Bazarr+ 2.8+ encrypts stored secrets in config.yaml with exact prefix
// "enc:v1:" (bazarr/secret_store/crypto.py:54,150-157: SECRET_MARKER_PREFIX,
// `isinstance(value, str) and value.startswith("enc:v1:")`, without trimming
// or matching other version prefixes).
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
// Returns undefined on any verification/decryption failure (tampered token,
// wrong master key, or legacy URLSafeSerializer payload).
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
    // Preserve decrypted plaintext verbatim (matching Bazarr+'s
    // secret_store/crypto.py:181,216); callers apply key-specific trimming.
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
// separators, and noncharacters as \uXXXX. Bazarr+ loads config.yaml with
// Dynaconf 3.2.13 (vendored ruamel safe_load: YAML 1.2 plus extra implicit
// resolvers for dates/timestamps, `_` digit separators, `0b` binary ints, and
// `=`), which would otherwise misparse unquoted scalars or raise ReaderError /
// ConstructorError.
export function formatYamlStringScalar(value: string): string {
  return escapeYamlUnsafeControls(JSON.stringify(value));
}

export function renderBazarrConfig(opts: BazarrConfigOptions): string {
  const sessionGeneration =
    typeof opts.sessionGeneration === "bigint" && opts.sessionGeneration >= 0n
      ? opts.sessionGeneration.toString()
      : typeof opts.sessionGeneration === "number" &&
          Number.isInteger(opts.sessionGeneration) &&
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

// Exact 18 converter prefixes in Bazarr+'s pinned Dynaconf 3.2.13
// (`dynaconf.utils.parse_conf.converters`). Dynaconf 3.2.13 dispatches via
// `data.startswith(tuple(converters.keys()))` before splitting on spaces, so
// strings like `@integer`, `@stranger`, and `@nullify` trigger converter
// dispatch (raising KeyError), while `@upper` (not in 3.2.13) is literal.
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

function collectTopLevelKeysWithMerge(
  doc: YAML.Document,
  map: YAMLMap,
  out: Set<string>,
  visited = new Set<unknown>(),
): void {
  if (visited.has(map)) return;
  visited.add(map);
  for (const pair of map.items) {
    if (isYamlMergeKey(pair.key, doc)) continue;
    const k = getYamlKeyValue(doc, pair.key);
    if (typeof k === "string") out.add(k);
  }
  for (const pair of map.items) {
    if (!isYamlMergeKey(pair.key, doc)) continue;
    const rawVal = resolveYamlNode(doc, pair.value);
    const sources: unknown[] = isSeq(rawVal)
      ? rawVal.items.map((item) => resolveYamlNode(doc, item))
      : [rawVal];
    for (const src of sources) {
      if (isMap(src)) {
        collectTopLevelKeysWithMerge(doc, src, out, visited);
      }
    }
  }
}

// `yaml` v2 represents `!!set` as a `YAMLMap` subclass (`YAMLSet`), whereas
// Dynaconf 3.2.13 constructs a Python `set` (not a `dict`). Use this guard
// wherever a genuine YAML mapping (root or managed section) is required.
function isPlainYamlMap(node: unknown): node is YAMLMap {
  return isMap(node) && node.tag !== "tag:yaml.org,2002:set";
}

// Exact Dynaconf 3.2.13 `Box._safe_attr` lowercase normalization
// (`dynaconf/vendor/box/box.py:281-296`): non-`[A-Za-z0-9_]` runs between
// valid identifier characters collapse to a single `_` (so `"session generation"`,
// `"session-generation"`, `"session generation "`, and `["session", "generation"]`
// resolve to `session_generation`, while keys with both leading and trailing
// non-identifier chars like `" auth "` or `"--auth--"` keep a trailing `_`
// per Python's `[:lastValid + 1]` slice).
function dynaconfBoxSafeAttrLower(raw: string): string {
  const out: string[] = [];
  let lastValid = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (/[A-Za-z0-9_]/.test(ch)) {
      lastValid = i;
      out.push(ch);
    } else if (out.length === 0) {
      continue;
    } else if (lastValid === i - 1) {
      out.push("_");
    }
  }
  return out.join("").slice(0, lastValid + 1).toLowerCase();
}

function findConflictingSectionsInDoc(doc: YAML.Document): string[] {
  if (!isPlainYamlMap(doc.contents)) return [];
  const topKeys = new Set<string>();
  collectTopLevelKeysWithMerge(doc, doc.contents, topKeys);
  const conflicts: string[] = [];
  for (const key of topKeys) {
    // Dynaconf 3.2.13 (`Settings.set` + `Box._safe_attr`) replaces `__` with `.`,
    // splits dotted keys into nested assignments, strips surrounding whitespace,
    // collapses non-identifier runs to `_`, and compares case-insensitively.
    // Any top-level key targeting a managed section other than the exact lowercase
    // section name (`AUTH`, ` auth `, `auth--`, `auth.type`, `auth__type`, etc.)
    // shadows or overrides that section.
    const rootSegment = key.replaceAll("__", ".").split(".", 1)[0].trim().toLowerCase();
    const safeRoot = dynaconfBoxSafeAttrLower(key);
    if (
      (BAZARR_MANAGED_SECTIONS.has(rootSegment) && key !== rootSegment) ||
      (BAZARR_MANAGED_SECTIONS.has(safeRoot) && key !== safeRoot)
    ) {
      conflicts.push(key);
    }
  }
  return conflicts.sort();
}

export function findConflictingBazarrSections(existingYaml: string): string[] {
  try {
    const doc = parseBazarrYamlDocument(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) return [];
    return findConflictingSectionsInDoc(doc);
  } catch {
    return [];
  }
}

// Exact 12 explicit YAML tags supported by Bazarr+'s pinned Dynaconf 3.2.13
// vendored `ruamel.yaml.constructor.SafeConstructor`.
const DYNACONF_SUPPORTED_YAML_TAGS = new Set([
  "tag:yaml.org,2002:binary",
  "tag:yaml.org,2002:bool",
  "tag:yaml.org,2002:float",
  "tag:yaml.org,2002:int",
  "tag:yaml.org,2002:map",
  "tag:yaml.org,2002:null",
  "tag:yaml.org,2002:omap",
  "tag:yaml.org,2002:pairs",
  "tag:yaml.org,2002:seq",
  "tag:yaml.org,2002:set",
  "tag:yaml.org,2002:str",
  "tag:yaml.org,2002:timestamp",
]);

// Exact `SafeConstructor.bool_values` in Dynaconf 3.2.13.
const DYNACONF_BOOL_VALUES = new Set([
  "false",
  "n",
  "no",
  "off",
  "on",
  "true",
  "y",
  "yes",
]);

// Exact `SafeConstructor.timestamp_regexp` in Dynaconf 3.2.13.
const DYNACONF_CONSTRUCTOR_TIMESTAMP_RE =
  /^([0-9]{4})-([0-9]{1,2})-([0-9]{1,2})(?:(?:[Tt]|[ \t]+)([0-9]{1,2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]*))?(?:[ \t]*(?:Z|([-+])([0-9]{1,2})(?::([0-9]{2}))?))?)?$/;

function isValidDynaconfIntString(raw: string): boolean {
  return parseDynaconfBigIntValue(raw) !== undefined;
}

function isValidDynaconfFloatString(raw: string): boolean {
  return parseDynaconfFloatValue(raw) !== undefined;
}

function isValidDynaconfTimestampString(raw: string): boolean {
  const m = DYNACONF_CONSTRUCTOR_TIMESTAMP_RE.exec(raw);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  // Use setUTCFullYear() rather than Date.UTC() so years 0001..0099 are not
  // mapped into 1901..1999.
  const dt = new Date(0);
  dt.setUTCFullYear(year, month - 1, day);
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return false;
  }
  if (m[4] !== undefined) {
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = Number(m[6]);
    if (hour > 23 || minute > 59 || second > 59) return false;
    const fracRaw = m[7];
    if (fracRaw && fracRaw.length > 0) {
      let fraction = Number(fracRaw.slice(0, 6).padEnd(6, "0"));
      if (fracRaw.length > 6 && Number(fracRaw[6]) > 4) {
        fraction += 1;
      }
      // Python datetime(..., microsecond) raises ValueError when ruamel's
      // 7th-digit rounding overflows to 1_000_000 (e.g. `.9999995..`).
      if (fraction > 999999) return false;
    }
    if (m[8] !== undefined && m[9] !== undefined) {
      const tzSign = m[8];
      const tzHour = Number(m[9]);
      const tzMinute = m[10] !== undefined ? Number(m[10]) : 0;
      // Match Python's `data -= timedelta(hours=tz_hour, minutes=tz_minute)`
      // representable year boundary (0001..9999) to catch OverflowError.
      const baseDt = new Date(0);
      baseDt.setUTCFullYear(year, month - 1, day);
      baseDt.setUTCHours(hour, minute, second, 0);
      const deltaMs = (tzHour * 60 + tzMinute) * 60_000 * (tzSign === "-" ? -1 : 1);
      const adjusted = new Date(baseDt.getTime() - deltaMs);
      const adjYear = adjusted.getUTCFullYear();
      if (adjYear < 1 || adjYear > 9999) return false;
    }
  }
  return true;
}

function isValidDynaconfBinaryString(raw: string): boolean {
  if (!/^[\x00-\x7f]*$/.test(raw)) return false;
  const stripped = raw.replace(/\s+/g, "");
  if (stripped.length % 4 !== 0) return false;
  return /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(stripped);
}

// Python 3.11+ default limit for decimal integer string conversion
// (`sys.int_info.default_max_str_digits`). Applies to base-10 integers only.
export const BAZARR_MAX_SESSION_GENERATION_DIGITS = 4300;
const PYTHON_MAX_INT_STR_DIGITS = BAZARR_MAX_SESSION_GENERATION_DIGITS;

function isWithinPythonDecimalIntDigitLimit(node: Scalar): boolean {
  if (node.format === "HEX" || node.format === "OCT" || node.format === "BIN") {
    return true;
  }
  if (typeof node.source === "string") {
    const s = node.source.replace(/_/g, "");
    const unsigned = s.startsWith("+") || s.startsWith("-") ? s.slice(1) : s;
    if (unsigned.startsWith("0x") || unsigned.startsWith("0o") || unsigned.startsWith("0b")) {
      return true;
    }
    return unsigned.length <= PYTHON_MAX_INT_STR_DIGITS;
  }
  if (typeof node.value === "bigint") {
    const abs = node.value < 0n ? -node.value : node.value;
    return abs.toString().length <= PYTHON_MAX_INT_STR_DIGITS;
  }
  return true;
}

function isValidDynaconfTaggedInt(node: Scalar): boolean {
  if (typeof node.value === "bigint") return isWithinPythonDecimalIntDigitLimit(node);
  return typeof node.value === "string" && isValidDynaconfIntString(node.value);
}

function isValidDynaconfTaggedFloat(node: Scalar): boolean {
  if (typeof node.value === "number") return true;
  return typeof node.value === "string" && isValidDynaconfFloatString(node.value);
}

function isValidDynaconfTaggedBool(node: Scalar): boolean {
  if (typeof node.value === "boolean") return true;
  return typeof node.value === "string" && DYNACONF_BOOL_VALUES.has(node.value.toLowerCase());
}

// Exact whitespace characters stripped by Python 3's `int()` and `float()`
// constructors (`Py_UNICODE_ISSPACE`). Unlike JS `String.prototype.trim()`,
// Python does NOT treat U+FEFF (BOM) as whitespace.
const PYTHON_NUMERIC_WS_EDGE_RE =
  /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;
const UNICODE_ND_CHAR_RE = /^\p{Nd}$/u;

function trimPythonNumericWhitespace(str: string): string {
  return str.replace(PYTHON_NUMERIC_WS_EDGE_RE, "");
}

// Convert Unicode General Category `Nd` decimal digits (e.g. `９`, `𝟙`) to
// ASCII `'0'..'9'`, matching Python 3's `int()` and `float()` digit handling.
// Every Unicode `Nd` script block is a contiguous 10-codepoint 0..9 sequence,
// so walking back to the start of the contiguous `Nd` run and taking `% 10`
// yields the exact decimal digit value across all Unicode blocks.
function normalizePythonDecimalDigits(str: string): string {
  return str.replace(/\p{Nd}/gu, (ch) => {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x30 && cp <= 0x39) return ch;
    let start = cp;
    while (start > 0 && UNICODE_ND_CHAR_RE.test(String.fromCodePoint(start - 1))) {
      start -= 1;
    }
    return String((cp - start) % 10);
  });
}

function parseDynaconfBigIntValue(raw: string): bigint | undefined {
  let s = raw.replace(/_/g, "");
  if (s.length === 0) return undefined;
  let sign = 1n;
  if (s[0] === "-") sign = -1n;
  if (s[0] === "+" || s[0] === "-") s = s.slice(1);
  if (s === "0") return 0n;
  const parsePythonInt = (str: string, base: 2 | 8 | 10 | 16): bigint | undefined => {
    const trimmed = trimPythonNumericWhitespace(str);
    if (trimmed.length === 0) return undefined;
    let innerSign = 1n;
    let digits = trimmed;
    if (digits[0] === "-") {
      innerSign = -1n;
      digits = digits.slice(1);
    } else if (digits[0] === "+") {
      digits = digits.slice(1);
    }
    digits = normalizePythonDecimalDigits(digits);
    if (base === 2 && /^0[bB]/.test(digits)) digits = digits.slice(2);
    else if (base === 8 && /^0[oO]/.test(digits)) digits = digits.slice(2);
    else if (base === 16 && /^0[xX]/.test(digits)) digits = digits.slice(2);
    if (digits.length === 0) return undefined;
    if (base === 10 && digits.length > PYTHON_MAX_INT_STR_DIGITS) return undefined;
    try {
      if (base === 2) {
        if (!/^[01]+$/.test(digits)) return undefined;
        return innerSign * BigInt(`0b${digits}`);
      }
      if (base === 8) {
        if (!/^[0-7]+$/.test(digits)) return undefined;
        return innerSign * BigInt(`0o${digits}`);
      }
      if (base === 16) {
        if (!/^[0-9a-fA-F]+$/.test(digits)) return undefined;
        return innerSign * BigInt(`0x${digits}`);
      }
      if (!/^[0-9]+$/.test(digits)) return undefined;
      return innerSign * BigInt(digits);
    } catch {
      return undefined;
    }
  };
  let val: bigint | undefined;
  if (s.startsWith("0b")) val = parsePythonInt(s.slice(2), 2);
  else if (s.startsWith("0x")) val = parsePythonInt(s.slice(2), 16);
  else if (s.startsWith("0o")) val = parsePythonInt(s.slice(2), 8);
  else val = parsePythonInt(s, 10);
  return val !== undefined ? sign * val : undefined;
}

function parseDynaconfFloatValue(raw: string): number | undefined {
  let s = raw.replace(/_/g, "").toLowerCase();
  if (s.length === 0) return undefined;
  let sign = 1;
  if (s[0] === "-") sign = -1;
  if (s[0] === "+" || s[0] === "-") s = s.slice(1);
  if (s === ".inf") return sign * Infinity;
  if (s === ".nan") return Number.NaN;
  const trimmed = trimPythonNumericWhitespace(s);
  if (trimmed.length === 0) return undefined;
  let innerSign = 1;
  let rest = trimmed;
  if (rest[0] === "-") {
    innerSign = -1;
    rest = rest.slice(1);
  } else if (rest[0] === "+") {
    rest = rest.slice(1);
  }
  if (rest === "inf" || rest === "infinity") return sign * innerSign * Infinity;
  if (rest === "nan") return Number.NaN;
  rest = normalizePythonDecimalDigits(rest);
  if (!/^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[-+]?[0-9]+)?$/.test(rest)) return undefined;
  return sign * innerSign * Number(rest);
}

function extractPairsOrOmapEntry(doc: YAML.Document, item: unknown): Pair | null {
  const resolved = resolveYamlNode(doc, item);
  if (isMap(resolved)) {
    return resolved.items.length === 1 && isPair(resolved.items[0]) ? resolved.items[0] : null;
  }
  return isPair(resolved) ? resolved : null;
}

// Compute a Python-equality-compatible key fingerprint for `!!omap` and
// mapping duplicate-key detection (`True == 1 == 1.0`, `False == 0 == -0.0`,
// `1_0 == 10 == 0xa`, `.nan == .NaN` via Dynaconf's shared `nan_value`
// singleton, `b"a" != "a"`, `"1" != 1`, normalized UTC timestamps).
// When `allowTopLevelSeqTuple` is true (ordinary mappings and `!!set`), a
// top-level sequence of hashable scalars is converted to a Python tuple just
// like Dynaconf 3.2.13's `construct_mapping`, while nested sequences and
// mappings remain `"__UNHASHABLE__"`.
function canonicalPythonKey(
  doc: YAML.Document,
  keyNode: unknown,
  allowTopLevelSeqTuple = false,
): string {
  const resolved = resolveYamlNode(doc, keyNode);
  if (isSeq(resolved)) {
    if (!allowTopLevelSeqTuple) return "__UNHASHABLE__";
    if (resolved.tag === "tag:yaml.org,2002:omap") return "__UNHASHABLE__";
    if (resolved.tag === "tag:yaml.org,2002:pairs") {
      if (resolved.items.length === 0) return "tuple:[]";
      const pairKeys: [string, string][] = [];
      for (const item of resolved.items) {
        const pair = extractPairsOrOmapEntry(doc, item);
        if (!pair) return "__UNHASHABLE__";
        const k = canonicalPythonKey(doc, pair.key, false);
        const v = canonicalPythonKey(doc, pair.value, false);
        if (k === "__UNHASHABLE__" || v === "__UNHASHABLE__") return "__UNHASHABLE__";
        pairKeys.push([k, v]);
      }
      return `pairs:${JSON.stringify(pairKeys)}`;
    }
    const elemKeys: string[] = [];
    for (const item of resolved.items) {
      const elem = canonicalPythonKey(doc, item, false);
      if (elem === "__UNHASHABLE__") return "__UNHASHABLE__";
      elemKeys.push(elem);
    }
    return `tuple:${JSON.stringify(elemKeys)}`;
  }
  if (!isScalar(resolved)) return "__UNHASHABLE__";
  const tag = resolved.tag;
  if (tag === "tag:yaml.org,2002:null" || (!tag && resolved.value === null)) {
    return "null";
  }
  if (tag === "tag:yaml.org,2002:str") {
    return `str:${String(resolved.value ?? "")}`;
  }
  if (tag === "tag:yaml.org,2002:binary") {
    const b64 = String(resolved.value ?? "").replace(/\s+/g, "");
    return `bytes:${Buffer.from(b64, "base64").toString("hex")}`;
  }
  if (tag === "tag:yaml.org,2002:bool" || (!tag && typeof resolved.value === "boolean")) {
    let b: boolean;
    if (typeof resolved.value === "boolean") {
      b = resolved.value;
    } else {
      const lower = String(resolved.value).toLowerCase();
      b = lower === "true" || lower === "y" || lower === "yes" || lower === "on";
    }
    return b ? "num:1" : "num:0";
  }
  if (tag === "tag:yaml.org,2002:int" || (!tag && typeof resolved.value === "bigint")) {
    const bi =
      typeof resolved.value === "bigint"
        ? resolved.value
        : parseDynaconfBigIntValue(String(resolved.value));
    return bi !== undefined ? `num:${bi.toString()}` : `str:${String(resolved.value)}`;
  }
  const canonicalFloat = (num: number): string => {
    if (Number.isNaN(num)) return "float:nan";
    if (!Number.isFinite(num)) return num < 0 ? "float:-inf" : "float:inf";
    if (Object.is(num, -0) || num === 0) return "num:0";
    if (Number.isInteger(num)) {
      return `num:${BigInt(num).toString()}`;
    }
    return `float:${num}`;
  };
  if (tag === "tag:yaml.org,2002:float" || (!tag && typeof resolved.value === "number")) {
    const num =
      typeof resolved.value === "number"
        ? resolved.value
        : parseDynaconfFloatValue(String(resolved.value));
    return num !== undefined ? canonicalFloat(num) : `str:${String(resolved.value)}`;
  }
  const canonicalTimestamp = (raw: string): string | undefined => {
    const m = DYNACONF_CONSTRUCTOR_TIMESTAMP_RE.exec(raw);
    if (!m) return undefined;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (m[4] === undefined) return `date:${year}-${month}-${day}`;
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = Number(m[6]);
    let fraction = 0;
    const fracRaw = m[7];
    if (fracRaw && fracRaw.length > 0) {
      fraction = Number(fracRaw.slice(0, 6).padEnd(6, "0"));
      if (fracRaw.length > 6 && Number(fracRaw[6]) > 4) fraction += 1;
    }
    const dt = new Date(0);
    dt.setUTCFullYear(year, month - 1, day);
    dt.setUTCHours(hour, minute, second, 0);
    let ms = dt.getTime();
    if (m[8] !== undefined && m[9] !== undefined) {
      const tzHour = Number(m[9]);
      const tzMinute = m[10] !== undefined ? Number(m[10]) : 0;
      ms -= (tzHour * 60 + tzMinute) * 60_000 * (m[8] === "-" ? -1 : 1);
    }
    return `datetime:${ms}.${fraction}`;
  };
  if (tag === "tag:yaml.org,2002:timestamp") {
    return canonicalTimestamp(String(resolved.value)) ?? `str:${String(resolved.value)}`;
  }
  if (!tag && (resolved.type === Scalar.PLAIN || resolved.type === undefined) && typeof resolved.value === "string") {
    const raw = resolved.value;
    const first = raw[0] ?? "";
    if (DYNACONF_INT_FIRST_CHARS.includes(first) && DYNACONF_PLAIN_INT_RE.test(raw)) {
      const bi = parseDynaconfBigIntValue(raw);
      if (bi !== undefined) return `num:${bi.toString()}`;
    }
    if (DYNACONF_FLOAT_FIRST_CHARS.includes(first) && DYNACONF_PLAIN_FLOAT_RE.test(raw)) {
      const num = parseDynaconfFloatValue(raw);
      if (num !== undefined) return canonicalFloat(num);
    }
    if (DYNACONF_TIMESTAMP_FIRST_CHARS.includes(first) && DYNACONF_PLAIN_TIMESTAMP_RE.test(raw)) {
      const ts = canonicalTimestamp(raw);
      if (ts !== undefined) return ts;
    }
  }
  return `str:${String(resolved.value ?? "")}`;
}

function validateMergeSourceKeys(
  doc: YAML.Document,
  valueNode: unknown,
  visited = new Set<unknown>(),
): string | null {
  const resolved = resolveYamlNode(doc, valueNode);
  if (visited.has(resolved)) return null;
  const nextVisited = new Set(visited);
  nextVisited.add(resolved);
  const checkMapSource = (src: YAMLMap): string | null => {
    for (const pair of src.items) {
      if (isYamlMergeKey(pair.key, doc)) {
        const nestedErr = validateMergeSourceKeys(doc, pair.value, nextVisited);
        if (nestedErr !== null) return nestedErr;
        continue;
      }
      if (canonicalPythonKey(doc, pair.key, true) === "__UNHASHABLE__") {
        return "config.yaml has unhashable key in merge source";
      }
    }
    return null;
  };
  if (isMap(resolved)) {
    return checkMapSource(resolved);
  }
  if (isSeq(resolved)) {
    for (const item of resolved.items) {
      const sub = resolveYamlNode(doc, item);
      if (!isMap(sub)) {
        return "config.yaml has invalid merge source";
      }
      const subErr = checkMapSource(sub);
      if (subErr !== null) return subErr;
    }
    return null;
  }
  return "config.yaml has invalid merge source";
}

function validateYamlMapKeys(doc: YAML.Document, map: YAMLMap): string | null {
  let seenMerge = false;
  const seenKeys = new Set<string>();
  for (const pair of map.items) {
    if (isYamlMergeKey(pair.key, doc)) {
      if (seenMerge) {
        return "config.yaml has duplicate merge key in mapping";
      }
      seenMerge = true;
      const mergeErr = validateMergeSourceKeys(doc, pair.value);
      if (mergeErr !== null) return mergeErr;
      continue;
    }
    const canonical = canonicalPythonKey(doc, pair.key, true);
    if (canonical === "__UNHASHABLE__") {
      return "config.yaml has unhashable key in mapping";
    }
    if (seenKeys.has(canonical)) {
      return "config.yaml has duplicate key in mapping";
    }
    seenKeys.add(canonical);
  }
  return null;
}

function validateAllMapKeysInDoc(doc: YAML.Document): string | null {
  let err: string | null = null;
  const pairsOrOmapEntryMaps = new Set<unknown>();
  visit(doc, {
    Seq(_key, node) {
      if (node.tag === "tag:yaml.org,2002:omap" || node.tag === "tag:yaml.org,2002:pairs") {
        for (const item of node.items) {
          if (isMap(item)) pairsOrOmapEntryMaps.add(item);
        }
      }
      return undefined;
    },
    Map(_key, node) {
      if (pairsOrOmapEntryMaps.has(node)) return undefined;
      err = validateYamlMapKeys(doc, node);
      if (err !== null) return visit.BREAK;
      return undefined;
    },
  });
  return err;
}

function isValidDynaconfPairsOrOmapSeq(node: YAMLSeq): boolean {
  const srcToken = (
    node as {
      srcToken?: {
        type?: string;
        items?: Array<{
          start?: Array<{ type?: string }>;
          key?: unknown;
          value?: {
            type?: string;
            start?: { source?: string };
            items?: Array<{ key?: unknown; value?: unknown }>;
          };
        }>;
      };
    }
  ).srcToken;
  if (srcToken && Array.isArray(srcToken.items)) {
    const isFlowSeq = srcToken.type === "flow-collection";
    for (let idx = 0; idx < srcToken.items.length; idx += 1) {
      const item = srcToken.items[idx];
      if (!item) return false;
      // Skip only a trailing-comma separator entry at the end of a flow
      // sequence (`[{a: 1},]`) or a comment/whitespace-only CST tail entry in a
      // block sequence (which lacks a `seq-item-ind` `-` token). Reject actual
      // empty block-sequence elements (`-` and `- # comment`).
      if (item.key === undefined && item.value === undefined) {
        if (isFlowSeq && idx === srcToken.items.length - 1) continue;
        const hasSeqItemInd =
          Array.isArray(item.start) && item.start.some((tok) => tok?.type === "seq-item-ind");
        if (!isFlowSeq && !hasSeqItemInd) continue;
        return false;
      }
      // Compact flow-pair syntax (`[a: 1, b: 2]`) is a valid single-entry map.
      if (item.key !== undefined) continue;
      const val = item.value;
      if (!val) return false;
      // Alias entries (`[*e]`) are validated against their resolved AST node.
      if (val.type === "alias") continue;
      const isMapToken =
        val.type === "block-map" ||
        (val.type === "flow-collection" && val.start?.source === "{");
      if (!isMapToken) return false;
      const mapItems = Array.isArray(val.items) ? val.items : [];
      const realEntries = mapItems.filter(
        (entry) => entry && (entry.key !== undefined || entry.value !== undefined),
      );
      if (realEntries.length !== 1) return false;
    }
  }
  return true;
}

// Validate that a parsed YAML Document can be constructed by Bazarr+'s pinned
// Dynaconf 3.2.13 YAML loader: valid syntax, mapping root, constructible via
// `doc.toJS()` (catching unresolved aliases like `*missing` and invalid merge
// sources like `<<: 123`), exact 12-tag `SafeConstructor` explicit-tag checks,
// and implicit plain-scalar constructor checks (calendar timestamp validity,
// malformed int/float literals, and reserved `=` / `<<` scalar values).
function validateYamlDocForDynaconf(doc: YAML.Document): string | null {
  if (doc.errors.length > 0) {
    return "config.yaml is not valid YAML";
  }
  if (!isPlainYamlMap(doc.contents)) {
    return "config.yaml is not a YAML mapping";
  }
  try {
    doc.toJS({ mapAsMap: true });
  } catch {
    return "config.yaml is not valid YAML";
  }
  let validationError: string | null = null;
  const pairsOrOmapEntryMaps = new Set<unknown>();
  const pairsOrOmapSeqs = new Set<unknown>();
  visit(doc, {
    Node(key, node, path) {
      if (validationError !== null) return visit.BREAK;
      const tag = (node as { tag?: unknown }).tag;
      if (typeof tag === "string" && tag.length > 0) {
        if (!DYNACONF_SUPPORTED_YAML_TAGS.has(tag)) {
          validationError = `config.yaml has unsupported YAML tag (${tag})`;
          return visit.BREAK;
        }
        if (tag === "tag:yaml.org,2002:map" || tag === "tag:yaml.org,2002:set") {
          if (!isMap(node)) {
            validationError = `config.yaml has invalid ${tag} node`;
            return visit.BREAK;
          }
          if (!(tag === "tag:yaml.org,2002:map" && pairsOrOmapEntryMaps.has(node))) {
            const mapErr = validateYamlMapKeys(doc, node);
            if (mapErr !== null) {
              validationError = mapErr;
              return visit.BREAK;
            }
          }
          return undefined;
        }
        if (tag === "tag:yaml.org,2002:seq") {
          if (!isSeq(node)) {
            validationError = `config.yaml has invalid ${tag} node`;
            return visit.BREAK;
          }
          return undefined;
        }
        if (tag === "tag:yaml.org,2002:omap" || tag === "tag:yaml.org,2002:pairs") {
          if (!isSeq(node) || !isValidDynaconfPairsOrOmapSeq(node)) {
            validationError = `config.yaml has invalid ${tag} node`;
            return visit.BREAK;
          }
          pairsOrOmapSeqs.add(node);
          const seenKeys = tag === "tag:yaml.org,2002:omap" ? new Set<string>() : null;
          for (const entry of node.items) {
            if (isMap(entry)) {
              pairsOrOmapEntryMaps.add(entry);
            }
            const pair = extractPairsOrOmapEntry(doc, entry);
            if (!pair) {
              validationError = `config.yaml has invalid ${tag} node`;
              return visit.BREAK;
            }
            if (isYamlMergeKey(pair.key, doc)) {
              validationError = `config.yaml has unquoted merge key in ${tag}`;
              return visit.BREAK;
            }
            if (seenKeys !== null) {
              const canonical = canonicalPythonKey(doc, pair.key, false);
              if (canonical === "__UNHASHABLE__") {
                validationError = "config.yaml has unhashable key in !!omap";
                return visit.BREAK;
              }
              if (seenKeys.has(canonical)) {
                validationError = "config.yaml has duplicate key in !!omap";
                return visit.BREAK;
              }
              seenKeys.add(canonical);
            }
          }
          return undefined;
        }
        if (!isScalar(node)) {
          validationError = `config.yaml has invalid ${tag} scalar`;
          return visit.BREAK;
        }
        if (tag === "tag:yaml.org,2002:int" && !isValidDynaconfTaggedInt(node)) {
          validationError = "config.yaml has invalid !!int scalar";
          return visit.BREAK;
        }
        if (tag === "tag:yaml.org,2002:float" && !isValidDynaconfTaggedFloat(node)) {
          validationError = "config.yaml has invalid !!float scalar";
          return visit.BREAK;
        }
        if (tag === "tag:yaml.org,2002:bool" && !isValidDynaconfTaggedBool(node)) {
          validationError = "config.yaml has invalid !!bool scalar";
          return visit.BREAK;
        }
        if (tag === "tag:yaml.org,2002:timestamp") {
          if (typeof node.value !== "string" || !isValidDynaconfTimestampString(node.value)) {
            validationError = "config.yaml has invalid !!timestamp scalar";
            return visit.BREAK;
          }
        }
        if (tag === "tag:yaml.org,2002:binary") {
          if (typeof node.value !== "string" || !isValidDynaconfBinaryString(node.value)) {
            validationError = "config.yaml has invalid !!binary scalar";
            return visit.BREAK;
          }
        }
        return undefined;
      }

      if (isMap(node)) {
        if (!pairsOrOmapEntryMaps.has(node)) {
          const mapErr = validateYamlMapKeys(doc, node);
          if (mapErr !== null) {
            validationError = mapErr;
            return visit.BREAK;
          }
        }
        return undefined;
      }

      if (isAlias(node)) {
        const resolved = resolveYamlNode(doc, node);
        if (key !== "key" && isYamlMergeKey(resolved, doc)) {
          validationError = "config.yaml has unquoted '<<' scalar rejected by Dynaconf";
          return visit.BREAK;
        }
        const parent = path[path.length - 1];
        if (!pairsOrOmapSeqs.has(parent)) {
          if (isMap(resolved) && pairsOrOmapEntryMaps.has(resolved)) {
            const mapErr = validateYamlMapKeys(doc, resolved);
            if (mapErr !== null) {
              validationError = mapErr;
              return visit.BREAK;
            }
          }
        }
        return undefined;
      }

      // Check untagged plain scalars against Dynaconf 3.2.13's implicit
      // constructor rules across the entire document.
      if (isScalar(node) && typeof node.value === "bigint" && !isWithinPythonDecimalIntDigitLimit(node)) {
        validationError = `config.yaml has decimal integer exceeding Python's ${PYTHON_MAX_INT_STR_DIGITS}-digit limit`;
        return visit.BREAK;
      }
      if (
        isScalar(node) &&
        (node.type === Scalar.PLAIN || node.type === undefined) &&
        typeof node.value === "string"
      ) {
        const raw = node.value;
        if (raw === "=") {
          validationError = "config.yaml has unquoted '=' scalar rejected by Dynaconf";
          return visit.BREAK;
        }
        if (raw === "<<" && key !== "key") {
          validationError = "config.yaml has unquoted '<<' scalar rejected by Dynaconf";
          return visit.BREAK;
        }
        const first = raw[0] ?? "";
        if (
          DYNACONF_TIMESTAMP_FIRST_CHARS.includes(first) &&
          DYNACONF_PLAIN_TIMESTAMP_RE.test(raw) &&
          !isValidDynaconfTimestampString(raw)
        ) {
          validationError = `config.yaml has invalid timestamp (${raw})`;
          return visit.BREAK;
        }
        if (
          DYNACONF_INT_FIRST_CHARS.includes(first) &&
          DYNACONF_PLAIN_INT_RE.test(raw) &&
          !isValidDynaconfIntString(raw)
        ) {
          validationError = `config.yaml has invalid integer literal (${raw})`;
          return visit.BREAK;
        }
        if (
          DYNACONF_FLOAT_FIRST_CHARS.includes(first) &&
          DYNACONF_PLAIN_FLOAT_RE.test(raw) &&
          !isValidDynaconfFloatString(raw)
        ) {
          validationError = `config.yaml has invalid float literal (${raw})`;
          return visit.BREAK;
        }
      }
      return undefined;
    },
  });
  if (validationError !== null) return validationError;
  return checkManagedSectionKeysInDoc(doc);
}

const BAZARR_MANAGED_FIELDS_BY_SECTION: Readonly<Record<string, ReadonlySet<string>>> = {
  auth: new Set(["type", "username", "password", "apikey", "session_generation"]),
  general: new Set([
    "flask_secret_key",
    "secrets_encryption_key",
    "setup_complete",
    "trusted_proxy",
    "use_sonarr",
    "use_radarr",
  ]),
  sonarr: new Set(["apikey", "ip", "port"]),
  radarr: new Set(["apikey", "ip", "port"]),
};

// Reject explicitly non-string tagged mapping keys (e.g. `!!binary type`,
// `!!binary auth`), non-canonical case/whitespace/dotted/dunder variants of
// managed nested keys (e.g. `SESSION_GENERATION`), YAML `!!set` sections, and
// Dynaconf conversion directives on managed sections or protected fields,
// including inherited `<<:` merge maps and aliased keys.
function checkManagedSectionKeysInDoc(doc: YAML.Document): string | null {
  if (!isPlainYamlMap(doc.contents)) return null;
  const checkManagedMapKeys = (
    map: YAMLMap,
    contextName: string,
    managedFields?: ReadonlySet<string>,
    visited = new Set<unknown>(),
  ): string | null => {
    if (visited.has(map)) return null;
    visited.add(map);
    for (const pair of map.items) {
      if (isYamlMergeKey(pair.key, doc)) {
        const rawVal = resolveYamlNode(doc, pair.value);
        const sources: unknown[] = isSeq(rawVal)
          ? rawVal.items.map((item) => resolveYamlNode(doc, item))
          : [rawVal];
        for (const src of sources) {
          if (isMap(src)) {
            const err = checkManagedMapKeys(src, contextName, managedFields, visited);
            if (err) return err;
          }
        }
        continue;
      }
      const resolvedKey = resolveYamlNode(doc, pair.key);
      if (
        isScalar(resolvedKey) &&
        resolvedKey.tag &&
        resolvedKey.tag !== "tag:yaml.org,2002:str"
      ) {
        return `config.yaml has non-string explicitly tagged key (${resolvedKey.tag} ${String(resolvedKey.value)}) in ${contextName}`;
      }
      if (managedFields) {
        const keyVal = getYamlKeyValue(doc, pair.key);
        if (typeof keyVal === "string") {
          const segmentField = keyVal
            .replaceAll("__", ".")
            .split(".", 1)[0]
            .trim()
            .toLowerCase();
          const safeAttrField = dynaconfBoxSafeAttrLower(keyVal);
          const matchedField = managedFields.has(segmentField)
            ? segmentField
            : managedFields.has(safeAttrField)
              ? safeAttrField
              : undefined;
          if (matchedField !== undefined && keyVal !== matchedField) {
            return `config.yaml has non-canonical key (${JSON.stringify(keyVal)}) in ${contextName}; use lowercase ${matchedField}`;
          }
        } else if (isSeq(resolvedKey)) {
          // Dynaconf's Box._safe_attr joins tuple keys with `_` (e.g.
          // `[session, generation]` -> `session_generation`).
          const parts: string[] = [];
          let allScalar = true;
          for (const item of resolvedKey.items) {
            const r = resolveYamlNode(doc, item);
            if (!isScalar(r)) {
              allScalar = false;
              break;
            }
            parts.push(String(r.value ?? ""));
          }
          if (allScalar && parts.length > 0) {
            const tupleSafeAttr = dynaconfBoxSafeAttrLower(parts.join("_"));
            if (managedFields.has(tupleSafeAttr)) {
              return `config.yaml has non-canonical tuple key in ${contextName}; use lowercase ${tupleSafeAttr}`;
            }
          }
        }
      }
    }
    return null;
  };
  const rootKeyErr = checkManagedMapKeys(doc.contents, "root");
  if (rootKeyErr) return rootKeyErr;
  for (const secName of BAZARR_MANAGED_SECTIONS) {
    const rawSec = getMapEntryWithMerge(doc, doc.contents, secName);
    const resolvedSec = resolveYamlNode(doc, rawSec);
    if (isMap(resolvedSec) && resolvedSec.tag === "tag:yaml.org,2002:set") {
      return `config.yaml ${secName} section is a YAML set, not a mapping`;
    }
    const secStrRes = resolveDynaconfStringScalar(doc, rawSec);
    if (secStrRes.kind === "string" && isDynaconfConverterDirective(secStrRes.value)) {
      return `config.yaml has Dynaconf conversion directive for ${secName} section; replace it with a literal YAML mapping before proceeding`;
    }
    if (isPlainYamlMap(resolvedSec)) {
      const secKeyErr = checkManagedMapKeys(
        resolvedSec,
        `${secName} section`,
        BAZARR_MANAGED_FIELDS_BY_SECTION[secName],
      );
      if (secKeyErr) return secKeyErr;
    }
  }
  // Reject Dynaconf conversion directives (`@int`, `@json`, `@jinja`, `@bool`,
  // `@str`, etc.) on installer-managed structural, numeric, boolean, and
  // Sonarr/Radarr connection fields so mergeBazarrConfig never resets
  // auth.session_generation or overwrites a converted custom setting.
  const directiveProtectedFields: ReadonlyArray<[string, string]> = [
    ["auth", "type"],
    ["auth", "session_generation"],
    ["sonarr", "ip"],
    ["sonarr", "apikey"],
    ["sonarr", "port"],
    ["radarr", "ip"],
    ["radarr", "apikey"],
    ["radarr", "port"],
    ["general", "setup_complete"],
    ["general", "trusted_proxy"],
    ["general", "use_sonarr"],
    ["general", "use_radarr"],
  ];
  for (const [secName, fieldName] of directiveProtectedFields) {
    const secMap = getSectionNode(doc, secName);
    if (!secMap) continue;
    const fieldRes = resolveDynaconfStringScalar(doc, getMapEntryWithMerge(doc, secMap, fieldName));
    if (fieldRes.kind === "string" && isDynaconfConverterDirective(fieldRes.value)) {
      return `config.yaml has Dynaconf conversion directive in ${secName}.${fieldName}; replace it with a literal YAML value before proceeding`;
    }
  }
  return null;
}

function validateMasterEncryptionKeyInDoc(doc: YAML.Document): string | null {
  const generalSection = getSectionNode(doc, "general");
  if (!generalSection) return null;
  const res = resolveDynaconfStringScalar(
    doc,
    getMapEntryWithMerge(doc, generalSection, "secrets_encryption_key"),
  );
  if (res.kind === "non-string") {
    return `config.yaml has non-string general.secrets_encryption_key (${res.reason}); restore config.yaml from backup before proceeding`;
  }
  if (
    res.kind === "string" &&
    !isEncryptedBazarrSecret(res.value) &&
    isDynaconfConverterDirective(res.value)
  ) {
    return "config.yaml has general.secrets_encryption_key starting with a Dynaconf conversion directive that Bazarr+ cannot load literally; restore config.yaml from backup before proceeding";
  }
  return null;
}

export function validateBazarrYamlForDynaconf(
  yamlText: string,
): { ok: true } | { ok: false; reason: string } {
  const doc = parseBazarrYamlDocument(yamlText);
  const err = validateYamlDocForDynaconf(doc) ?? validateMasterEncryptionKeyInDoc(doc);
  return err ? { ok: false, reason: err } : { ok: true };
}

// Tag-aware resolution for `auth.type`: accepts only untagged or `!!str`
// `"form"` / `"basic"`, or untagged / `!!null` `null`. Rejects non-string
// explicit tags like `!!binary form` (which Dynaconf constructs as `bytes`,
// causing Bazarr+ to reset `auth.type` to `None`).
function resolveBazarrAuthTypeNode(
  doc: YAML.Document,
  node: unknown,
): "form" | "basic" | null | undefined {
  const resolved = resolveYamlNode(doc, node);
  if (!isScalar(resolved)) return undefined;
  if (resolved.tag) {
    if (resolved.tag === "tag:yaml.org,2002:null") return null;
    if (resolved.tag !== "tag:yaml.org,2002:str") return undefined;
  }
  const val = resolved.value;
  if (val === "form" || val === "basic" || val === null) return val;
  return undefined;
}

function formatDiagnosticValue(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  return JSON.stringify(value);
}

/**
 * Validate that an existing Bazarr+ config.yaml is a readable YAML mapping with
 * valid Dynaconf-constructible YAML, an explicit `auth.type` (`"form"`,
 * `"basic"`, or deliberate `null`), no conflicting top-level Dynaconf section
 * overrides (`AUTH`, `auth.type`, `auth__type`, etc.), and no plaintext
 * `auth.username`, `auth.password`, `general.flask_secret_key`, or
 * `general.secrets_encryption_key` starting with a pinned Dynaconf 3.2.13
 * converter prefix.
 * Bazarr+ defaults missing `auth.type` to `None` (unauthenticated UI with API
 * key exposed), so incomplete or malformed configs must not be deployed blindly.
 */
export function validateBazarrAuthConfig(
  yamlText: string,
): { ok: true } | { ok: false; reason: string } {
  if (isEmptyBazarrYaml(yamlText)) {
    return { ok: false, reason: "config.yaml is empty" };
  }
  const sectionConflicts = findConflictingBazarrSections(yamlText);
  if (sectionConflicts.length > 0) {
    return {
      ok: false,
      reason: `config.yaml has conflicting top-level key(s) (${sectionConflicts.join(", ")}) that shadow or override lowercase Dynaconf sections; consolidate them under lowercase nested sections`,
    };
  }
  const doc = parseBazarrYamlDocument(yamlText);
  const syntaxError = validateYamlDocForDynaconf(doc);
  if (syntaxError) {
    return { ok: false, reason: syntaxError };
  }
  const authSection = getSectionNode(doc, "auth");
  if (!authSection) {
    return { ok: false, reason: "config.yaml is missing the auth section" };
  }
  const typeNode = getMapEntryWithMerge(doc, authSection, "type");
  if (typeNode === undefined) {
    return { ok: false, reason: "config.yaml is missing an explicit auth.type" };
  }
  const resolvedType = resolveYamlNode(doc, typeNode);
  const authType = resolveBazarrAuthTypeNode(doc, typeNode);
  if (authType === undefined) {
    const diagValue = isScalar(resolvedType)
      ? resolvedType.tag
        ? `${resolvedType.tag} ${String(resolvedType.value)}`
        : resolvedType.value
      : undefined;
    return {
      ok: false,
      reason: `config.yaml has invalid auth.type (${formatDiagnosticValue(diagValue)})`,
    };
  }
  for (const field of ["username", "password"] as const) {
    const res = resolveDynaconfStringScalar(doc, getMapEntryWithMerge(doc, authSection, field));
    if (
      res.kind === "string" &&
      !isEncryptedBazarrSecret(res.value) &&
      isDynaconfConverterDirective(res.value)
    ) {
      return {
        ok: false,
        reason: `config.yaml has auth.${field} starting with a Dynaconf conversion directive that Bazarr+ cannot load literally`,
      };
    }
  }
  const masterKeyError = validateMasterEncryptionKeyInDoc(doc);
  if (masterKeyError) {
    return { ok: false, reason: masterKeyError };
  }
  const generalSection = getSectionNode(doc, "general");
  if (generalSection) {
    const res = resolveDynaconfStringScalar(
      doc,
      getMapEntryWithMerge(doc, generalSection, "flask_secret_key"),
    );
    if (res.kind === "non-string") {
      return {
        ok: false,
        reason: `config.yaml has non-string general.flask_secret_key (${res.reason})`,
      };
    }
    if (
      res.kind === "string" &&
      !isEncryptedBazarrSecret(res.value) &&
      isDynaconfConverterDirective(res.value)
    ) {
      return {
        ok: false,
        reason:
          "config.yaml has general.flask_secret_key starting with a Dynaconf conversion directive that Bazarr+ cannot load literally",
      };
    }
  }
  return { ok: true };
}

// Implicit non-string plain-scalar patterns in Dynaconf 3.2.13's vendored
// ruamel.yaml.resolver.Resolver (matching exact first-character triggers).
const DYNACONF_INT_FIRST_CHARS = "+-0123456789";
const DYNACONF_PLAIN_INT_RE =
  /^(?:[-+]?0b[01_]+|[-+]?0o?[0-7_]+|[-+]?[0-9_]+|[-+]?0x[0-9a-fA-F_]+)$/;
const DYNACONF_FLOAT_FIRST_CHARS = "+-.0123456789";
const DYNACONF_PLAIN_FLOAT_RE =
  /^(?:[-+]?[0-9][0-9_]*\.[0-9_]*(?:[eE][-+]?[0-9]+)?|[-+]?[0-9][0-9_]*(?:[eE][-+]?[0-9]+)|[-+]?\.[0-9_]+(?:[eE][-+][0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const DYNACONF_TIMESTAMP_FIRST_CHARS = "0123456789";
const DYNACONF_PLAIN_TIMESTAMP_RE =
  /^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[Tt]|[ \t]+)[0-9]{1,2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9]{1,2}(?::[0-9]{2})?))?)$/;

type DynaconfStringResolution =
  | { kind: "absent" }
  | { kind: "string"; value: string }
  | { kind: "non-string"; reason: string };

// Resolve a YAML AST node according to Bazarr+'s pinned Dynaconf 3.2.13
// vendored ruamel safe_load string semantics so plain scalars like `0b1101`,
// `1_000`, `2026-01-01`, `1_000.5`, `=`, or explicitly tagged `!!int 1_000`
// are classified as non-strings just as Dynaconf resolves them.
function resolveDynaconfStringScalar(
  doc: YAML.Document,
  node: unknown,
): DynaconfStringResolution {
  const resolved = resolveYamlNode(doc, node);
  if (resolved === undefined) return { kind: "absent" };
  if (!isScalar(resolved)) {
    return { kind: "non-string", reason: "value is not a string scalar" };
  }
  if (resolved.tag) {
    if (resolved.tag === "tag:yaml.org,2002:null") {
      return { kind: "absent" };
    }
    if (resolved.tag !== "tag:yaml.org,2002:str") {
      return {
        kind: "non-string",
        reason: `value has non-string YAML tag (${resolved.tag})`,
      };
    }
    return { kind: "string", value: String(resolved.value ?? "") };
  }
  if (resolved.value === null || resolved.value === undefined) {
    return { kind: "absent" };
  }
  if (typeof resolved.value !== "string") {
    return { kind: "non-string", reason: "value is not a string" };
  }
  if (resolved.type === Scalar.PLAIN || resolved.type === undefined) {
    const raw = resolved.value;
    if (raw === "=" || raw === "<<") {
      return {
        kind: "non-string",
        reason: `unquoted '${raw}' is a reserved YAML indicator rejected by Dynaconf`,
      };
    }
    const first = raw[0] ?? "";
    if (DYNACONF_INT_FIRST_CHARS.includes(first) && DYNACONF_PLAIN_INT_RE.test(raw)) {
      return {
        kind: "non-string",
        reason: "unquoted numeric literal is parsed as an integer by Dynaconf",
      };
    }
    if (DYNACONF_FLOAT_FIRST_CHARS.includes(first) && DYNACONF_PLAIN_FLOAT_RE.test(raw)) {
      return {
        kind: "non-string",
        reason: "unquoted float literal is parsed as a float by Dynaconf",
      };
    }
    if (
      DYNACONF_TIMESTAMP_FIRST_CHARS.includes(first) &&
      DYNACONF_PLAIN_TIMESTAMP_RE.test(raw)
    ) {
      return {
        kind: "non-string",
        reason: "unquoted timestamp literal is parsed as a date/datetime by Dynaconf",
      };
    }
  }
  return { kind: "string", value: resolved.value };
}

function getSectionNode(doc: YAML.Document, sectionName: string): YAMLMap | undefined {
  if (!isPlainYamlMap(doc.contents)) return undefined;
  const raw = getMapEntryWithMerge(doc, doc.contents, sectionName);
  const resolved = resolveYamlNode(doc, raw);
  return isPlainYamlMap(resolved) ? resolved : undefined;
}

// Read auth.apikey from an existing Bazarr+ config.yaml. Supports both
// plaintext keys and Bazarr+ 2.8+ Fernet-encrypted keys ("enc:v1:...") when
// general.secrets_encryption_key is present. Never returns raw ciphertext.
export function readExistingBazarrApiKey(existingYaml: string): string | undefined {
  try {
    const doc = parseBazarrYamlDocument(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) return undefined;
    if (validateAllMapKeysInDoc(doc) !== null) return undefined;
    const authSection = getSectionNode(doc, "auth");
    if (!authSection) return undefined;
    const keyRes = resolveDynaconfStringScalar(
      doc,
      getMapEntryWithMerge(doc, authSection, "apikey"),
    );
    if (keyRes.kind !== "string" || keyRes.value.trim().length === 0) return undefined;
    const key = keyRes.value;
    if (!isEncryptedBazarrSecret(key)) {
      // Preserve plaintext API key verbatim (Bazarr+'s _safe_apikey_compare
      // compares X-API-KEY byte-for-byte without trimming).
      return key;
    }
    const generalSection = getSectionNode(doc, "general");
    if (!generalSection) return undefined;
    const masterRes = resolveDynaconfStringScalar(
      doc,
      getMapEntryWithMerge(doc, generalSection, "secrets_encryption_key"),
    );
    if (masterRes.kind !== "string" || !masterRes.value.trim()) {
      return undefined;
    }
    const decrypted = decryptBazarrFernetSecret(key, masterRes.value);
    return decrypted !== undefined && decrypted.trim().length > 0 ? decrypted : undefined;
  } catch {
    return undefined;
  }
}

// HTTP/1.1 field-value safety for X-API-KEY: visible ASCII (0x21..0x7E) or
// internal ASCII spaces only, verified against runtime Fetch/Bun Headers.
// Rejects leading/trailing whitespace, control characters (0x00..0x1F, 0x7F),
// and non-ASCII/non-Latin-1 characters that HTTP headers strip, drop, or throw
// TypeError on while Bazarr+'s _safe_apikey_compare checks bytes verbatim.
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

// Validate that any existing auth.apikey in config.yaml (plaintext or
// Fernet-decrypted) is a Dynaconf-valid string and HTTP-header-safe for
// X-API-KEY. Used by `update` pre-deploy (which does not rewrite or repair
// blank/non-string keys in config.yaml). Missing/null keys and undecryptable
// `enc:v1:` ciphertexts pass so normal bootstrap or encrypted-key recovery
// handles them.
export function validateExistingBazarrApiKeyForHttp(
  existingYaml: string,
): { ok: true } | { ok: false; reason: string } {
  try {
    const doc = parseBazarrYamlDocument(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) {
      return { ok: true };
    }
    const authSection = getSectionNode(doc, "auth");
    if (!authSection) return { ok: true };
    const keyRes = resolveDynaconfStringScalar(
      doc,
      getMapEntryWithMerge(doc, authSection, "apikey"),
    );
    if (keyRes.kind === "absent") {
      return { ok: true };
    }
    if (keyRes.kind === "non-string") {
      return { ok: false, reason: `auth.apikey ${keyRes.reason}` };
    }
    const rawKey = keyRes.value;
    if (!isEncryptedBazarrSecret(rawKey)) {
      if (isDynaconfConverterDirective(rawKey)) {
        return {
          ok: false,
          reason:
            "auth.apikey starts with a Dynaconf conversion directive that Bazarr+ cannot load literally",
        };
      }
      if (!isHttpHeaderSafeBazarrApiKey(rawKey)) {
        return {
          ok: false,
          reason:
            "auth.apikey is empty or contains whitespace, control, or non-ASCII characters",
        };
      }
      return { ok: true };
    }
    const generalSection = getSectionNode(doc, "general");
    if (!generalSection) return { ok: true };
    const masterRes = resolveDynaconfStringScalar(
      doc,
      getMapEntryWithMerge(doc, generalSection, "secrets_encryption_key"),
    );
    if (masterRes.kind !== "string" || !masterRes.value.trim()) {
      return { ok: true };
    }
    const decrypted = decryptBazarrFernetSecret(rawKey, masterRes.value);
    if (decrypted !== undefined && !isHttpHeaderSafeBazarrApiKey(decrypted)) {
      return {
        ok: false,
        reason:
          "decrypted auth.apikey contains whitespace, control, or non-ASCII characters",
      };
    }
    return { ok: true };
  } catch {
    return { ok: true };
  }
}

export function hasEncryptedBazarrApiKey(existingYaml: string): boolean {
  try {
    const doc = parseBazarrYamlDocument(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) return false;
    if (validateAllMapKeysInDoc(doc) !== null) return false;
    const authSection = getSectionNode(doc, "auth");
    if (!authSection) return false;
    const keyRes = resolveDynaconfStringScalar(
      doc,
      getMapEntryWithMerge(doc, authSection, "apikey"),
    );
    return keyRes.kind === "string" && isEncryptedBazarrSecret(keyRes.value);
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
    !isEncryptedBazarrSecret(value) &&
    !isDynaconfConverterDirective(value)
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
    const doc = parseBazarrYamlDocument(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) return undefined;
    if (validateAllMapKeysInDoc(doc) !== null) return undefined;
    const generalSection = getSectionNode(doc, "general");
    if (!generalSection) return undefined;
    const secretRes = resolveDynaconfStringScalar(
      doc,
      getMapEntryWithMerge(doc, generalSection, "flask_secret_key"),
    );
    if (secretRes.kind !== "string" || secretRes.value.trim().length === 0) return undefined;
    const rawSecret = secretRes.value;
    if (!isEncryptedBazarrSecret(rawSecret)) {
      return isValidBazarrFlaskSecret(rawSecret) ? rawSecret : undefined;
    }
    const masterRes = resolveDynaconfStringScalar(
      doc,
      getMapEntryWithMerge(doc, generalSection, "secrets_encryption_key"),
    );
    if (masterRes.kind !== "string" || !masterRes.value.trim()) {
      return undefined;
    }
    const decrypted = decryptBazarrFernetSecret(rawSecret, masterRes.value);
    return isValidBazarrFlaskSecret(decrypted) ? decrypted : undefined;
  } catch {
    return undefined;
  }
}

function resolveYamlNode(doc: YAML.Document, node: unknown): unknown {
  let cur: unknown = node;
  const seen = new Set<unknown>();
  while (isAlias(cur) && !seen.has(cur)) {
    seen.add(cur);
    cur = cur.resolve(doc);
  }
  return cur;
}

function isYamlMergeKey(key: unknown, doc?: YAML.Document): boolean {
  const resolved = doc ? resolveYamlNode(doc, key) : key;
  if (!isScalar(resolved)) return false;
  // Explicitly string-tagged keys (`!!str <<: ...`) are literal string keys
  // named "<<", never YAML 1.1 merge instructions.
  if (resolved.tag && resolved.tag !== "tag:yaml.org,2002:merge") return false;
  if (
    typeof resolved.value === "symbol" &&
    (resolved.source === "<<" || resolved.value.description === "<<")
  ) {
    return true;
  }
  return resolved.value === "<<" && (resolved.type === Scalar.PLAIN || resolved.type === undefined);
}

function getYamlKeyValue(doc: YAML.Document, key: unknown): unknown {
  const resolved = resolveYamlNode(doc, key);
  if (!isScalar(resolved)) return resolved;
  // Explicitly non-string tagged keys (e.g. `!!binary type: form`,
  // `!!timestamp ...`) construct non-string Python keys (bytes/date) in
  // Dynaconf and must never match string section or field names.
  if (resolved.tag && resolved.tag !== "tag:yaml.org,2002:str") {
    return Symbol.for(`yaml-tagged:${resolved.tag}:${String(resolved.value)}`);
  }
  return resolved.value;
}

// Deep-clone a YAML AST node while resolving every inner `Alias` at its exact
// original position in `doc` and stripping all anchors on cloned nodes. Because
// `alias.resolve(doc)` runs on the original attached `Alias` node before the
// clone is inserted elsewhere, reused anchor names elsewhere in the document
// can never hijack relocated pairs, rescued aliases, or materialized sections,
// and no new alias cycles can be introduced.
function cloneMaterialized(
  doc: YAML.Document,
  node: unknown,
  active = new Set<unknown>(),
): any {
  if (isAlias(node)) {
    const resolved = node.resolve(doc);
    if (!resolved) {
      return node.clone();
    }
    if (active.has(node) || active.has(resolved)) {
      if (isMap(resolved)) return new YAMLMap(resolved.schema);
      if (isSeq(resolved)) return new YAMLSeq(resolved.schema);
      return new Scalar(null);
    }
    active.add(node);
    try {
      const cloned = cloneMaterialized(doc, resolved, active);
      copyYamlNodePresentation(node, cloned);
      return cloned;
    } finally {
      active.delete(node);
    }
  }
  if (isPair(node)) {
    return new Pair(
      cloneMaterialized(doc, node.key, active),
      cloneMaterialized(doc, node.value, active),
    );
  }
  if (isMap(node)) {
    if (active.has(node)) return new YAMLMap(node.schema);
    active.add(node);
    try {
      const cloned = Object.create(
        Object.getPrototypeOf(node),
        Object.getOwnPropertyDescriptors(node),
      ) as typeof node;
      cloned.anchor = undefined;
      if (node.range) cloned.range = [...node.range];
      cloned.items = node.items.map((item) => cloneMaterialized(doc, item, active));
      return cloned;
    } finally {
      active.delete(node);
    }
  }
  if (isSeq(node)) {
    if (active.has(node)) return new YAMLSeq(node.schema);
    active.add(node);
    try {
      const cloned = Object.create(
        Object.getPrototypeOf(node),
        Object.getOwnPropertyDescriptors(node),
      ) as typeof node;
      cloned.anchor = undefined;
      if (node.range) cloned.range = [...node.range];
      cloned.items = node.items.map((item) => cloneMaterialized(doc, item, active));
      return cloned;
    } finally {
      active.delete(node);
    }
  }
  if (isScalar(node)) {
    const cloned = node.clone() as Scalar;
    cloned.anchor = undefined;
    return cloned;
  }
  return node;
}

// Materialize any aliased mapping keys (`*k: value`) in `map` to cloned
// resolved keys so `YAMLMap.has()` / `getIn()` / `setIn()` match the same
// keys as Dynaconf / ruamel instead of appending duplicate literal keys.
function copyYamlNodePresentation(fromNode: unknown, toNode: unknown): void {
  if (!fromNode || typeof fromNode !== "object" || !toNode || typeof toNode !== "object") return;
  const src = fromNode as { commentBefore?: string | null; comment?: string | null; spaceBefore?: boolean };
  const dst = toNode as { commentBefore?: string | null; comment?: string | null; spaceBefore?: boolean };
  dst.commentBefore = src.commentBefore ?? null;
  dst.comment = src.comment ?? null;
  if (src.spaceBefore !== undefined) {
    dst.spaceBefore = src.spaceBefore;
  } else {
    delete dst.spaceBefore;
  }
}

function materializeAliasedKeysInMap(doc: YAML.Document, map: YAMLMap): void {
  for (const pair of map.items) {
    if (isAlias(pair.key)) {
      const oldKey = pair.key;
      const newKey = cloneMaterialized(doc, oldKey);
      copyYamlNodePresentation(oldKey, newKey);
      pair.key = newKey;
    }
  }
}

// Look up a key in a YAMLMap, following YAML 1.1 `<<` merge keys (single alias
// or sequence of aliases) and aliased mapping keys in standard precedence order
// without mutating the AST.
function getMapEntryWithMerge(
  doc: YAML.Document,
  map: YAMLMap,
  keyName: string,
  visited = new Set<unknown>(),
): unknown {
  if (visited.has(map)) return undefined;
  visited.add(map);
  for (const pair of map.items) {
    if (isYamlMergeKey(pair.key, doc)) continue;
    if (getYamlKeyValue(doc, pair.key) === keyName) {
      return pair.value;
    }
  }
  for (const pair of map.items) {
    if (!isYamlMergeKey(pair.key, doc)) continue;
    const rawVal = resolveYamlNode(doc, pair.value);
    const sources: unknown[] = isSeq(rawVal)
      ? rawVal.items.map((item) => resolveYamlNode(doc, item))
      : [rawVal];
    for (const src of sources) {
      if (!isMap(src)) continue;
      const found = getMapEntryWithMerge(doc, src, keyName, visited);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

// Materialize any `Alias` anywhere in `doc` (outside `skipNode`) whose
// nearest-preceding resolved target (`alias.resolve(doc)`) is one of the exact
// AST nodes in `targetNodes` (matched by object identity, NOT by anchor name,
// so reused YAML anchor names elsewhere in the document are never mis-bound).
function rescueAliasesToNodes(
  doc: YAML.Document,
  targetNodes: Set<any>,
  skipNode?: unknown,
): void {
  if (targetNodes.size === 0) return;
  const replacements: Array<{ parent: unknown; key: unknown; replacement: any }> = [];
  visit(doc, {
    Pair(_key, pair) {
      if (skipNode !== undefined && pair === skipNode) return visit.SKIP;
      return undefined;
    },
    Node(_key, node) {
      if (skipNode !== undefined && node === skipNode) return visit.SKIP;
      return undefined;
    },
    Alias(key, alias, path) {
      const resolved = alias.resolve(doc);
      if (!resolved || !targetNodes.has(resolved)) {
        return undefined;
      }
      const replacement = cloneMaterialized(doc, resolved);
      copyYamlNodePresentation(alias, replacement);
      replacements.push({
        parent: path[path.length - 1],
        key,
        replacement,
      });
      return undefined;
    },
  });
  for (const { parent, key, replacement } of replacements) {
    if (isPair(parent)) {
      if (key === "key") parent.key = replacement;
      else parent.value = replacement;
    } else if (isSeq(parent) && typeof key === "number") {
      parent.items[key] = replacement;
    } else if (parent === doc) {
      doc.contents = replacement;
    }
  }
}

function collectAnchoredNodes(root: unknown): Set<any> {
  const anchored = new Set<any>();
  if (!root || typeof root !== "object") return anchored;
  visit(root as any, {
    Node(_key, n) {
      if (n && typeof n === "object" && "anchor" in n) {
        const anchorName = (n as { anchor?: string }).anchor;
        if (typeof anchorName === "string" && anchorName.length > 0) {
          anchored.add(n);
        }
      }
    },
  });
  return anchored;
}

// Expand any `<<` merge keys on a YAMLMap directly onto the map (cloning merged
// pairs without duplicating YAML anchors, attaching them before rescuing
// aliases to removed inline anchors by exact node identity) so AST edits
// preserve inherited keys and match `YAML.parse(..., { merge: true })` / ruamel.
function expandMergeKeysInMap(
  doc: YAML.Document,
  map: YAMLMap,
  visited = new Set<unknown>(),
): void {
  if (visited.has(map)) return;
  visited.add(map);
  const mergePairs = map.items.filter((pair) => isYamlMergeKey(pair.key, doc));
  if (mergePairs.length === 0) return;

  const explicitPairsByKey = new Map<string, Pair>();
  for (const pair of map.items) {
    if (isYamlMergeKey(pair.key, doc)) continue;
    explicitPairsByKey.set(canonicalPythonKey(doc, pair.key, true), pair);
  }

  // Collect merged pairs in Dynaconf 3.2.13's exact Python insertion order
  // (`flatten_mapping`: nested merges in reversed sequence order first, then
  // own direct pairs), so the first inserted Python-equivalent key object
  // survives while the highest-precedence value wins.
  const collectMergedPairsInPythonOrder = (src: YAMLMap, seen: Set<unknown>): Pair[] => {
    if (seen.has(src)) return [];
    const nextSeen = new Set(seen);
    nextSeen.add(src);
    const collected: Pair[] = [];
    for (const pair of src.items) {
      if (!isYamlMergeKey(pair.key, doc)) continue;
      const val = resolveYamlNode(doc, pair.value);
      const targets = isSeq(val)
        ? [...val.items].reverse().map((item) => resolveYamlNode(doc, item))
        : [val];
      for (const target of targets) {
        if (isMap(target)) {
          collected.push(...collectMergedPairsInPythonOrder(target, nextSeen));
        }
      }
    }
    for (const pair of src.items) {
      if (!isYamlMergeKey(pair.key, doc)) {
        collected.push(pair);
      }
    }
    return collected;
  };

  // Process each `<<` merge pair at its exact original index in `map.items`,
  // materializing inner aliases against their original source scope in `doc`
  // before splicing, then rescuing any external aliases to removed inline
  // anchors by exact node identity.
  for (let i = 0; i < map.items.length; i += 1) {
    const mergePair = map.items[i];
    if (!isYamlMergeKey(mergePair.key, doc)) continue;
    const val = resolveYamlNode(doc, mergePair.value);
    const targets = isSeq(val)
      ? [...val.items].reverse().map((item) => resolveYamlNode(doc, item))
      : [val];
    const mergedByKey = new Map<string, { firstKey: unknown; lastPair: Pair }>();
    for (const target of targets) {
      if (!isMap(target)) continue;
      for (const pair of collectMergedPairsInPythonOrder(target, new Set(visited))) {
        const k = canonicalPythonKey(doc, pair.key, true);
        const prev = mergedByKey.get(k);
        if (prev) {
          prev.lastPair = pair;
        } else {
          mergedByKey.set(k, { firstKey: pair.key, lastPair: pair });
        }
      }
    }
    const toAdd: Pair[] = [];
    for (const [k, { firstKey, lastPair }] of mergedByKey) {
      const explicitPair = explicitPairsByKey.get(k);
      if (explicitPair) {
        if (!k.startsWith("str:")) {
          const oldKey = explicitPair.key;
          const keyAnchors = collectAnchoredNodes(oldKey);
          rescueAliasesToNodes(doc, keyAnchors, oldKey);
          const newKey = cloneMaterialized(doc, firstKey);
          copyYamlNodePresentation(oldKey, newKey);
          explicitPair.key = newKey;
        }
        continue;
      }
      const cloned = cloneMaterialized(doc, lastPair) as Pair;
      if (lastPair.key !== firstKey && !k.startsWith("str:")) {
        const newKey = cloneMaterialized(doc, firstKey);
        copyYamlNodePresentation(cloned.key, newKey);
        cloned.key = newKey;
      }
      toAdd.push(cloned);
      explicitPairsByKey.set(k, cloned);
    }
    if (toAdd.length > 0) {
      map.items.splice(i + 1, 0, ...toAdd);
    }
    const removedAnchors = collectAnchoredNodes(mergePair);
    rescueAliasesToNodes(doc, removedAnchors, mergePair);
    map.items.splice(i, 1);
    i += toAdd.length - 1;
  }
}

function parseBazarrNonNegativeIntNode(node: unknown, doc?: YAML.Document): bigint | undefined {
  const resolved = doc ? resolveYamlNode(doc, node) : node;
  if (!isScalar(resolved)) return undefined;
  // Reject explicit non-int YAML tags (e.g. `!!str 5`), matching Bazarr+'s
  // integer validator.
  if (resolved.tag && resolved.tag !== "tag:yaml.org,2002:int") return undefined;
  const raw = resolved.value;
  // With `intAsBigInt: true`, every YAML integer resolves to `bigint` while
  // every float (`1.0`, `1e3`, `1.5`, `1e30`) resolves to `number`. Reject
  // floats to match Bazarr+'s strict `isinstance(v, int)` validator.
  if (typeof raw === "bigint") return raw >= 0n ? raw : undefined;
  // Explicit `!!int` tags override scalar quoting in Dynaconf 3.2.13
  // (e.g. `!!int "9_999"`, `!!int "0x1_0"`).
  if (resolved.tag === "tag:yaml.org,2002:int" && typeof raw === "string") {
    const bi = parseDynaconfBigIntValue(raw);
    return bi !== undefined && bi >= 0n ? bi : undefined;
  }
  // Dynaconf 3.2.13's vendored ruamel loader also resolves plain (unquoted)
  // lowercase-prefix and underscore YAML integer forms (`1_000`, `+_9999`,
  // `0b1101`, `0o77`, `0x1_0`) that `yaml` v2 leaves as plain strings. Quoted
  // strings and uppercase prefixes (`0X10`, `0B11`) remain rejected.
  if (typeof raw === "string" && (resolved.type === Scalar.PLAIN || resolved.type === undefined)) {
    const first = raw[0] ?? "";
    if (DYNACONF_INT_FIRST_CHARS.includes(first) && DYNACONF_PLAIN_INT_RE.test(raw)) {
      const bi = parseDynaconfBigIntValue(raw);
      return bi !== undefined && bi >= 0n ? bi : undefined;
    }
  }
  return undefined;
}

export function readExistingBazarrSessionGeneration(existingYaml: string): bigint | undefined {
  try {
    const doc = parseBazarrYamlDocument(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) return undefined;
    if (validateAllMapKeysInDoc(doc) !== null) return undefined;
    const authSection = getSectionNode(doc, "auth");
    if (!authSection) return undefined;
    const genNode = getMapEntryWithMerge(doc, authSection, "session_generation");
    return parseBazarrNonNegativeIntNode(genNode, doc);
  } catch {
    return undefined;
  }
}

export function readExistingBazarrAuthType(
  existingYaml: string,
): "form" | "basic" | null | undefined {
  try {
    const doc = parseBazarrYamlDocument(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) return undefined;
    if (validateAllMapKeysInDoc(doc) !== null) return undefined;
    if (findConflictingSectionsInDoc(doc).length > 0) return undefined;
    if (checkManagedSectionKeysInDoc(doc) !== null) return undefined;
    const authSection = getSectionNode(doc, "auth");
    if (!authSection) return undefined;
    return resolveBazarrAuthTypeNode(doc, getMapEntryWithMerge(doc, authSection, "type"));
  } catch {
    return undefined;
  }
}

function readPlaintextOrDecryptedBazarrAuth(existingYaml: string): {
  authType: "form" | "basic" | null | undefined;
  username: string | undefined;
  password: string | undefined;
} {
  try {
    const doc = parseBazarrYamlDocument(existingYaml);
    if (doc.errors.length > 0 || !isPlainYamlMap(doc.contents)) {
      return { authType: undefined, username: undefined, password: undefined };
    }
    if (validateAllMapKeysInDoc(doc) !== null) {
      return { authType: undefined, username: undefined, password: undefined };
    }
    if (findConflictingSectionsInDoc(doc).length > 0) {
      return { authType: undefined, username: undefined, password: undefined };
    }
    if (checkManagedSectionKeysInDoc(doc) !== null) {
      return { authType: undefined, username: undefined, password: undefined };
    }
    const authSection = getSectionNode(doc, "auth");
    if (!authSection) {
      return { authType: undefined, username: undefined, password: undefined };
    }
    const authType = resolveBazarrAuthTypeNode(
      doc,
      getMapEntryWithMerge(doc, authSection, "type"),
    );
    const generalSection = getSectionNode(doc, "general");
    const masterRes = generalSection
      ? resolveDynaconfStringScalar(
          doc,
          getMapEntryWithMerge(doc, generalSection, "secrets_encryption_key"),
        )
      : { kind: "absent" as const };
    const masterKey =
      masterRes.kind === "string" && masterRes.value.trim().length > 0
        ? masterRes.value
        : undefined;
    const resolveSecret = (keyName: string): string | undefined => {
      const res = resolveDynaconfStringScalar(
        doc,
        getMapEntryWithMerge(doc, authSection, keyName),
      );
      if (res.kind !== "string") return undefined;
      if (!isEncryptedBazarrSecret(res.value)) {
        if (isDynaconfConverterDirective(res.value)) return undefined;
        return res.value;
      }
      if (!masterKey) return undefined;
      return decryptBazarrFernetSecret(res.value, masterKey);
    };
    return {
      authType,
      username: resolveSecret("username"),
      password: resolveSecret("password"),
    };
  } catch {
    return { authType: undefined, username: undefined, password: undefined };
  }
}

// Verify whether `existingYaml` matches `expectedHash` (and `expectedAuthType` /
// `expectedUsername` when specified) for `auth.password` and `auth.username`
// (supporting both plaintext values and Bazarr+ 2.8+ Fernet-encrypted values
// when general.secrets_encryption_key is present). Treats `auth.type === null`
// as a match ONLY when `expectedAuthType` is `null` or unspecified.
export function bazarrConfigMatchesPasswordHash(
  existingYaml: string,
  expectedHash: string,
  expectedAuthType?: "form" | "basic" | null,
  expectedUsername?: string,
): boolean {
  const { authType, username, password } = readPlaintextOrDecryptedBazarrAuth(existingYaml);
  if (expectedAuthType !== undefined && authType !== expectedAuthType) {
    return false;
  }
  if (authType === null) return true;
  if (authType !== "form" && authType !== "basic") return false;
  if (expectedUsername !== undefined && username !== expectedUsername) return false;
  return password === expectedHash;
}

// Verify whether `existingYaml`'s stored auth credentials (plaintext or
// Fernet-encrypted) match `adminPassword` (and `expectedUsername` /
// `expectedAuthType` when given). When `expectedAuthType` is `null`, requires
// `auth.type === null`. When `expectedAuthType` is omitted (e.g. legacy
// pending state written before `bazarr_restart_expected_auth_type` existed),
// fails closed on `auth.type === null` so an unexpected flush to disabled auth
// can never clear a pending restart obligation.
export function bazarrConfigMatchesAdminPassword(
  existingYaml: string,
  adminPassword: string,
  expectedUsername?: string,
  expectedAuthType?: "form" | "basic" | null,
): boolean {
  const { authType, username, password } = readPlaintextOrDecryptedBazarrAuth(existingYaml);
  if (expectedAuthType === null) {
    return authType === null;
  }
  if (expectedAuthType !== undefined && authType !== expectedAuthType) {
    return false;
  }
  if (authType !== "form" && authType !== "basic") return false;
  if (expectedUsername !== undefined && username !== expectedUsername) return false;
  if (!password) return false;
  return verifyBazarrPbkdf2Hash(adminPassword, password);
}

// Stringifier for YAML numeric scalars that fixes `yaml` v2's `/^\d/` check on
// negative floats (`-1.0`, `-1.`, `-0.0`), preserves `bigint` precision for
// large integers, and emits YAML 1.1/1.2-compatible scientific notation (`1.0e-7`).
function stringifyYamlNumberSafe({ format, minFractionDigits, value }: Scalar): string {
  if (typeof value === "bigint") return String(value);
  if (typeof value === "string") {
    // Preserve valid Dynaconf tagged underscore/prefix numeric scalars
    // (e.g. `!!int 1_000`, `!!float 1_000.5`) verbatim instead of coercing
    // through Number() to `.nan`. Quote values containing whitespace, newlines,
    // or non-ASCII digits (e.g. `!!int " 9999 "`, `!!int "９９９９"`) so
    // serialized YAML stays valid.
    return /\s|[^\x21-\x7e]/.test(value) ? JSON.stringify(value) : value;
  }
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return Number.isNaN(num) ? ".nan" : num < 0 ? "-.inf" : ".inf";
  let n = Object.is(num, -0) ? "-0" : JSON.stringify(num);
  if (!format && minFractionDigits) {
    if (/^-?\d+(?:\.\d+)?$/.test(n)) {
      let i = n.indexOf(".");
      if (i < 0) {
        i = n.length;
        n += ".";
      }
      let d = minFractionDigits - (n.length - i - 1);
      while (d-- > 0) n += "0";
    } else {
      n = n.replace(/^(-?\d+)([eE][+-]?\d+)$/, "$1.0$2");
    }
  }
  return n;
}

function stringifyYamlExpSafe({ value }: Scalar): string {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return Number.isNaN(num) ? ".nan" : num < 0 ? "-.inf" : ".inf";
  return num.toExponential().replace(/^(-?\d+)([eE][+-]?\d+)$/, "$1.0$2");
}

const SIGNED_FLOAT_TAG: ScalarTag = {
  identify: (value: unknown) => typeof value === "number",
  default: true,
  tag: "tag:yaml.org,2002:float",
  test: /^[-+]?(?:\.[0-9]+|[0-9]+\.[0-9]*)$/,
  resolve(str: string) {
    const node = new Scalar(parseFloat(str));
    const dot = str.indexOf(".");
    if (dot !== -1) {
      node.minFractionDigits = Math.max(str.length - dot - 1, 1);
    }
    return node;
  },
  stringify: stringifyYamlNumberSafe,
};

// Match Dynaconf 3.2.13's vendored ruamel.yaml.resolver.Resolver float-exp
// rule: a leading-dot exponent requires an explicit sign (`[eE][-+][0-9]+`),
// so `.5e2`, `+.5e2`, `-.5e2`, and `.5E2` remain plain strings instead of
// being parsed as floats and re-emitted as `5.0e+1`.
const DYNACONF_FLOAT_EXP_RE =
  /^[-+]?(?:[0-9]+(?:\.[0-9]*)?[eE][-+]?[0-9]+|\.[0-9]+[eE][-+][0-9]+)$/;

// Preserve explicit `!!timestamp` scalars as their exact decoded text instead
// of converting through JS `Date` (which truncates microseconds and downgrades
// midnight `datetime` values like `2026-01-01T00:00:00Z` to `date`).
const PRESERVED_TIMESTAMP_TAG: ScalarTag = {
  identify: () => false,
  tag: "tag:yaml.org,2002:timestamp",
  resolve(str: string) {
    return new Scalar(str);
  },
  stringify(item: Scalar) {
    return String(item.value);
  },
};

// Preserve explicit `!!binary` scalars as their exact decoded text so
// Base64 padding/character validation sees the original scalar before any
// Buffer re-encoding, and serialize valid Base64 compactly on a single line.
const PRESERVED_BINARY_TAG: ScalarTag = {
  identify: () => false,
  tag: "tag:yaml.org,2002:binary",
  resolve(str: string) {
    return new Scalar(str);
  },
  stringify(item: Scalar) {
    return String(item.value).replace(/\s+/g, "");
  },
};

// Preserve `!!omap` and `!!pairs` entries as their original `YAMLMap` / `Alias`
// sequence items without unwrapping pairs, so entry anchors (unique or reused),
// comments, flow/block formatting, and distinct Python key types survive
// round-trips intact while `validateYamlDocForDynaconf` enforces exact
// Dynaconf 3.2.13 structure and uniqueness rules.
function makePreservedPairsOrOmapTag(
  tag: "tag:yaml.org,2002:omap" | "tag:yaml.org,2002:pairs",
) {
  return {
    collection: "seq" as const,
    identify: () => false,
    default: false,
    tag,
    resolve(seq: YAMLSeq) {
      return seq;
    },
  };
}

const PRESERVED_OMAP_TAG = makePreservedPairsOrOmapTag("tag:yaml.org,2002:omap");
const PRESERVED_PAIRS_TAG = makePreservedPairsOrOmapTag("tag:yaml.org,2002:pairs");

function parseBazarrYamlDocument(yamlText: string): YAML.Document {
  const doc = YAML.parseDocument(yamlText, {
    keepSourceTokens: true,
    intAsBigInt: true,
    merge: true,
    uniqueKeys: false,
    customTags: (tags) => [
      SIGNED_FLOAT_TAG,
      PRESERVED_TIMESTAMP_TAG,
      PRESERVED_BINARY_TAG,
      PRESERVED_OMAP_TAG,
      PRESERVED_PAIRS_TAG,
      ...tags.map((t) => {
        if (typeof t !== "object" || t === null || "collection" in t) return t;
        if (t.tag === "tag:yaml.org,2002:bool") {
          return {
            ...t,
            stringify(item: Scalar) {
              if (typeof item.value === "boolean") return item.value ? "true" : "false";
              if (typeof item.value === "string") {
                const lower = item.value.toLowerCase();
                if (lower === "false" || lower === "n" || lower === "no" || lower === "off") {
                  return "false";
                }
                if (lower === "true" || lower === "y" || lower === "yes" || lower === "on") {
                  return "true";
                }
              }
              return String(item.value);
            },
          };
        }
        if (t.tag === "tag:yaml.org,2002:float" && t.format === "EXP") {
          return { ...t, test: DYNACONF_FLOAT_EXP_RE, stringify: stringifyYamlExpSafe };
        }
        if ((t.tag === "tag:yaml.org,2002:int" || t.tag === "tag:yaml.org,2002:float") && !t.format) {
          return { ...t, stringify: stringifyYamlNumberSafe };
        }
        return t;
      }),
    ],
  });
  // `yaml` v2's `merge.isMergeKey` treats plain `!!str <<` scalars as merge
  // keys during `doc.toJS()`, rejecting scalar/sequence values. Quote explicit
  // `!!str <<` scalars so `doc.toJS()` and serialization keep them as literal
  // `"<<"` strings across ordinary maps, `!!omap`, and `!!pairs`.
  visit(doc, {
    Scalar(_k, node) {
      if (
        node.tag === "tag:yaml.org,2002:str" &&
        node.value === "<<" &&
        (node.type === Scalar.PLAIN || node.type === undefined)
      ) {
        node.type = Scalar.QUOTE_DOUBLE;
      }
    },
  });
  // `yaml` v2 appends `tag:yaml.org,2002:merge` AFTER `customTags` when
  // `merge: true`, and its default `identify` matches plain string `"<<"` too,
  // silently unquoting quoted `"<<"` scalars into `<<`. Clone and restrict it
  // to real `Symbol(<<)` merge keys without mutating the shared tag singleton.
  doc.schema.tags = doc.schema.tags.map((tag) =>
    tag && typeof tag === "object" && "tag" in tag && tag.tag === "tag:yaml.org,2002:merge"
      ? { ...tag, identify: (value: unknown) => typeof value === "symbol" }
      : tag,
  );
  return doc;
}

// Merge installer-owned wiring keys into an existing Bazarr+ config.yaml using
// AST-preserving YAML.parseDocument edits so untouched user/provider keys keep
// their quoting, comments, large integer precision, and signed float types
// (including `1.0`, `1.`, `0.`, `-1.0`, `-1.`, `-0.0`) as well as Dynaconf
// plain-string forms like `.5e2`.
// Preserves general.secrets_encryption_key, explicit auth.type: null (disabled
// authentication), provider credentials, enabled_providers, and custom
// general.trusted_proxy.
export function mergeBazarrConfig(
  existingYaml: string,
  opts: BazarrConfigOptions,
  mergeOpts: MergeBazarrConfigOptions = {},
): string {
  const outDoc = parseBazarrYamlDocument(existingYaml);
  const syntaxError =
    validateYamlDocForDynaconf(outDoc) ?? validateMasterEncryptionKeyInDoc(outDoc);
  if (syntaxError) {
    throw new Error(`existing Bazarr ${syntaxError}`);
  }
  if (!isPlainYamlMap(outDoc.contents)) {
    throw new Error("existing Bazarr config.yaml is not a YAML mapping");
  }
  const sectionConflicts = findConflictingSectionsInDoc(outDoc);
  if (sectionConflicts.length > 0) {
    throw new Error(
      `existing Bazarr config.yaml has conflicting top-level key(s) (${sectionConflicts.join(", ")}) that shadow or override lowercase Dynaconf sections; consolidate them under lowercase nested sections`,
    );
  }
  // Materialize root-level aliased keys and expand root-level `<<:` merge keys
  // first so inherited or aliased top-level sections (`auth`, `general`,
  // `sonarr`, `radarr`) are materialized before section edits instead of being
  // duplicated or shadowed by empty replacement maps.
  materializeAliasedKeysInMap(outDoc, outDoc.contents);
  expandMergeKeysInMap(outDoc, outDoc.contents);

  const rootMap = outDoc.contents;
  const findStringPair = (map: YAMLMap, keyName: string): Pair | undefined =>
    map.items.find(
      (pair) => !isYamlMergeKey(pair.key, outDoc) && getYamlKeyValue(outDoc, pair.key) === keyName,
    );
  const getSectionMap = (name: string): YAMLMap | undefined => {
    const pair = findStringPair(rootMap, name);
    return pair && isPlainYamlMap(pair.value) ? pair.value : undefined;
  };
  const getSectionFieldNode = (section: string, key: string): unknown => {
    const secMap = getSectionMap(section);
    return secMap ? findStringPair(secMap, key)?.value : undefined;
  };
  const setSectionFieldNode = (section: string, key: string, nextNode: unknown): void => {
    const secMap = getSectionMap(section);
    if (!secMap) return;
    const pair = findStringPair(secMap, key);
    if (pair) {
      pair.value = nextNode;
    } else {
      secMap.items.push(new Pair(new Scalar(key), nextNode));
    }
  };

  const ensureSection = (name: string): void => {
    const existingPair = findStringPair(rootMap, name);
    const existing = existingPair?.value;
    if (isAlias(existing)) {
      const resolved = resolveYamlNode(outDoc, existing);
      if (isPlainYamlMap(resolved)) {
        const cloned = cloneMaterialized(outDoc, resolved);
        if (isPlainYamlMap(cloned)) {
          copyYamlNodePresentation(existing, cloned);
          materializeAliasedKeysInMap(outDoc, cloned);
          expandMergeKeysInMap(outDoc, cloned);
          existingPair!.value = cloned;
          return;
        }
      }
    }
    if (isPlainYamlMap(existing)) {
      materializeAliasedKeysInMap(outDoc, existing);
      // If this section itself carries an anchor (e.g. `sonarr: &arr { ... }`)
      // referenced by another section (`radarr: { <<: *arr }`) or untouched key,
      // materialize those aliases against the ORIGINAL unedited map BEFORE
      // mutating this section so edits to one section never bleed into another.
      if (existing.anchor) {
        rescueAliasesToNodes(outDoc, new Set([existing]), existing);
      }
      expandMergeKeysInMap(outDoc, existing);
      return;
    }
    if (existing !== undefined) {
      // Rescue every anchor inside an invalid non-map section (e.g.
      // `general: &a null`, `sonarr: &s [bad]`) before replacing it so
      // external aliases never become dangling references.
      const removedAnchors = collectAnchoredNodes(existing);
      rescueAliasesToNodes(outDoc, removedAnchors, existing);
    }
    const freshMap = outDoc.createNode({});
    if (existingPair) {
      existingPair.value = freshMap;
    } else {
      rootMap.items.push(new Pair(new Scalar(name), freshMap));
    }
  };
  // Materialize all installer-managed sections upfront before editing any keys
  // so cross-section aliases/merges always read pre-edit state cleanly.
  const targetSections = [
    "auth",
    "general",
    ...(opts.sonarrApiKey ? ["sonarr"] : []),
    ...(opts.radarrApiKey ? ["radarr"] : []),
  ];
  for (const sec of targetSections) {
    ensureSection(sec);
  }
  const getValidDynaconfString = (section: string, key: string): string | undefined => {
    const res = resolveDynaconfStringScalar(outDoc, getSectionFieldNode(section, key));
    if (res.kind !== "string") return undefined;
    if (!isEncryptedBazarrSecret(res.value) && isDynaconfConverterDirective(res.value)) {
      return undefined;
    }
    return res.value;
  };
  const isValidDynaconfNonEmptyString = (section: string, key: string): boolean => {
    const val = getValidDynaconfString(section, key);
    return val !== undefined && val.trim().length > 0;
  };
  // Bazarr+ validates Sonarr/Radarr ports as integers in 1..65535
  // (bazarr/app/config.py:1110, 1194).
  const isValidBazarrPort = (section: string, key: string): boolean => {
    const port = parseBazarrNonNegativeIntNode(getSectionFieldNode(section, key), outDoc);
    return port !== undefined && port >= 1n && port <= 65535n;
  };
  const getVal = (section: string, key: string): unknown => {
    const raw = getSectionFieldNode(section, key);
    const resolved = resolveYamlNode(outDoc, raw);
    return isScalar(resolved) ? resolved.value : resolved;
  };
  const hasKey = (section: string, key: string): boolean => {
    const secMap = getSectionMap(section);
    return secMap !== undefined && findStringPair(secMap, key) !== undefined;
  };
  const quotedPaths: Array<[string, string]> = [
    ["auth", "apikey"],
    ["auth", "username"],
    ["auth", "password"],
    ["general", "flask_secret_key"],
    ["general", "secrets_encryption_key"],
    ["sonarr", "apikey"],
    ["radarr", "apikey"],
  ];
  const quotedPathSet = new Set(quotedPaths.map(([s, k]) => `${s}.${k}`));
  const replaceScalarClean = (path: [string, string], nextValue: unknown): void => {
    const [section, key] = path;
    const existing = getSectionFieldNode(section, key);
    const fresh = new Scalar(nextValue);
    if (typeof nextValue === "string" && quotedPathSet.has(`${section}.${key}`)) {
      fresh.type = Scalar.QUOTE_DOUBLE;
    }
    if (isScalar(existing)) {
      copyYamlNodePresentation(existing, fresh);
      if (existing.anchor) {
        // Materialize aliases referencing this anchored scalar with its
        // original pre-edit value before overwriting so edits to one field
        // (e.g. `auth.session_generation: &g 9999`, `sonarr.ip: &host ""`)
        // never leak into sibling sections (`sonarr.port: *g`, `radarr.ip: *host`)
        // or unrelated provider entries.
        rescueAliasesToNodes(outDoc, new Set([existing]), existing);
      }
    } else if (existing !== undefined) {
      copyYamlNodePresentation(existing, fresh);
      // Replacing a malformed anchored collection (e.g. `apikey: &a [foo]`)
      // must rescue every anchor inside that subtree before overwriting so
      // external aliases never become dangling references.
      const removedAnchors = collectAnchoredNodes(existing);
      rescueAliasesToNodes(outDoc, removedAnchors, existing);
    }
    setSectionFieldNode(section, key, fresh);
  };

  ensureSection("auth");
  if (mergeOpts.forceApiKey || !isValidDynaconfNonEmptyString("auth", "apikey")) {
    replaceScalarClean(["auth", "apikey"], opts.bazarrApiKey);
  }

  // Preserve valid explicit auth.type ("form", "basic", or deliberate null).
  // Normalize missing or invalid values (e.g. "", "Form", "bogus", booleans,
  // `!!bool false`, `!!int 1`, `!!binary form`) to a fresh "form" scalar so
  // Bazarr+ does not reset invalid validators to None at boot. Refuse to
  // downgrade an enabled auth mode to null against the actual document being
  // merged.
  // Match Bazarr+'s _auth_identity() = (type, username, password) contract
  // (bazarr/app/config.py:882-894, 4486-4488, 5135-5154): advance
  // auth.session_generation whenever the effective login identity changes
  // (whether via credential sync, repairing an invalid auth.type, or filling
  // missing credentials).
  const prevAuthType = resolveBazarrAuthTypeNode(outDoc, getSectionFieldNode("auth", "type"));
  const prevAuthUsername = getValidDynaconfString("auth", "username");
  const prevAuthPassword = getValidDynaconfString("auth", "password");
  if (opts.authType === null && (prevAuthType === "form" || prevAuthType === "basic")) {
    throw new Error(
      `Refusing to downgrade existing Bazarr auth.type (${JSON.stringify(prevAuthType)}) to null during config merge; ` +
        `update bazarr_restart_expected_auth_type in state.json to ${JSON.stringify(prevAuthType)} to keep authentication enabled, ` +
        `or disable authentication in the Bazarr+ UI (or stop the container before setting auth.type: null) and re-run install --resume`,
    );
  }
  const isValidAuthType =
    prevAuthType === "form" || prevAuthType === "basic" || prevAuthType === null;
  if (mergeOpts.forceAuthType !== undefined) {
    replaceScalarClean(["auth", "type"], mergeOpts.forceAuthType);
  } else if (!isValidAuthType) {
    replaceScalarClean(["auth", "type"], "form");
  }
  const nextAuthType = resolveBazarrAuthTypeNode(outDoc, getSectionFieldNode("auth", "type"));
  const authDisabled = nextAuthType === null;
  if (!authDisabled) {
    if (mergeOpts.syncCredentials || !isValidDynaconfNonEmptyString("auth", "username")) {
      replaceScalarClean(["auth", "username"], opts.username);
    }
    if (mergeOpts.syncCredentials || !isValidDynaconfNonEmptyString("auth", "password")) {
      replaceScalarClean(["auth", "password"], opts.passwordHash);
    }
  }
  const loginChanged =
    prevAuthType !== nextAuthType ||
    prevAuthUsername !== getValidDynaconfString("auth", "username") ||
    prevAuthPassword !== getValidDynaconfString("auth", "password");
  const prevGen =
    parseBazarrNonNegativeIntNode(getSectionFieldNode("auth", "session_generation"), outDoc) ?? 0n;
  const requestedGen =
    typeof opts.sessionGeneration === "bigint" && opts.sessionGeneration >= 0n
      ? opts.sessionGeneration
      : typeof opts.sessionGeneration === "number" &&
          Number.isInteger(opts.sessionGeneration) &&
          opts.sessionGeneration >= 0
        ? BigInt(opts.sessionGeneration)
        : 0n;
  if (loginChanged || requestedGen > prevGen) {
    const minNext = requestedGen > prevGen ? requestedGen : prevGen + 1n;
    if (minNext.toString().length > PYTHON_MAX_INT_STR_DIGITS) {
      throw new Error(
        `Bazarr auth.session_generation exceeds Python's ${PYTHON_MAX_INT_STR_DIGITS}-digit decimal integer limit`,
      );
    }
    // Always replace auth.session_generation with a fresh plain bigint integer
    // Scalar (rescuing any external aliases with the pre-edit value first) so
    // any previously malformed float, EXP, or `!!str`-tagged scalar metadata
    // cannot leak onto the new integer value and external aliases keep their
    // original values.
    replaceScalarClean(["auth", "session_generation"], minNext);
  }

  ensureSection("general");
  const existingFlaskRes = resolveDynaconfStringScalar(
    outDoc,
    getSectionFieldNode("general", "flask_secret_key"),
  );
  if (existingFlaskRes.kind !== "string" || !isValidBazarrFlaskSecret(existingFlaskRes.value)) {
    replaceScalarClean(["general", "flask_secret_key"], opts.flaskSecretKey);
  }
  if (!hasKey("general", "setup_complete") || getVal("general", "setup_complete") === undefined) {
    replaceScalarClean(["general", "setup_complete"], true);
  }
  if (!hasKey("general", "trusted_proxy") || getVal("general", "trusted_proxy") === undefined) {
    replaceScalarClean(["general", "trusted_proxy"], "127.0.0.1");
  }

  if (opts.sonarrApiKey) {
    ensureSection("sonarr");
    if (!isValidDynaconfNonEmptyString("sonarr", "apikey")) {
      replaceScalarClean(["sonarr", "apikey"], opts.sonarrApiKey);
    }
    if (!isValidDynaconfNonEmptyString("sonarr", "ip")) replaceScalarClean(["sonarr", "ip"], "sonarr");
    if (!isValidBazarrPort("sonarr", "port")) replaceScalarClean(["sonarr", "port"], 8989n);
    if (!hasKey("general", "use_sonarr") || getVal("general", "use_sonarr") === undefined) {
      replaceScalarClean(["general", "use_sonarr"], true);
    }
  }

  if (opts.radarrApiKey) {
    ensureSection("radarr");
    if (!isValidDynaconfNonEmptyString("radarr", "apikey")) {
      replaceScalarClean(["radarr", "apikey"], opts.radarrApiKey);
    }
    if (!isValidDynaconfNonEmptyString("radarr", "ip")) replaceScalarClean(["radarr", "ip"], "radarr");
    if (!isValidBazarrPort("radarr", "port")) replaceScalarClean(["radarr", "port"], 7878n);
    if (!hasKey("general", "use_radarr") || getVal("general", "use_radarr") === undefined) {
      replaceScalarClean(["general", "use_radarr"], true);
    }
  }

  for (const [section, key] of quotedPaths) {
    const node = getSectionFieldNode(section, key);
    if (
      isScalar(node) &&
      typeof node.value === "string" &&
      (!node.tag || node.tag === "tag:yaml.org,2002:str")
    ) {
      node.type = Scalar.QUOTE_DOUBLE;
    } else if (typeof node === "string") {
      const scalar = new Scalar(node);
      scalar.type = Scalar.QUOTE_DOUBLE;
      setSectionFieldNode(section, key, scalar);
    }
  }
  visit(outDoc, {
    Scalar(_key, node) {
      if (typeof node.value === "string" && YAML_UNSAFE_CTRL_TEST_RE.test(node.value)) {
        node.type = Scalar.QUOTE_DOUBLE;
      } else if (typeof node.value === "number") {
        // Preserve float type for untouched integral-valued floats like `1.` or
        // `0.` so YAML loaders (ruamel / PyYAML) still parse them as float.
        const raw = (node as { srcToken?: { source?: string } }).srcToken?.source ?? "";
        if (raw.includes(".")) {
          node.minFractionDigits = Math.max(node.minFractionDigits ?? 0, 1);
        }
      }
    },
  });
  return escapeYamlUnsafeControls(outDoc.toString({ lineWidth: 0 }));
}
