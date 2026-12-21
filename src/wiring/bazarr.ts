import { withRetry, fetchWithRetry } from "../lib/retry.js";

// Wires Bazarr's language settings and default language profile via its REST API,
// preserving any existing user-created profiles and enabled languages on reconfigure.
// Verified against bazarr/api/system/settings.py, languages_profiles.py, and
// announcements.py on Bazarr+ 2.8.3. Auth uses the X-API-KEY header.

export interface BazarrWiringOptions {
  apiKey: string;
  languages: string[]; // ISO 639-1 codes e.g. ["en", "hu"]
  base?: string;
}

export interface LegacyTranslatorConfirmOptions {
  apiKey: string;
  base?: string;
  // When arrstack just stopped and removed the legacy sidecar, poll briefly
  // for Bazarr+'s legacy_drain watcher to emit the notice before giving up.
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
  log?: (msg: string) => void;
}

export type LegacyTranslatorConfirmResult = "confirmed" | "none" | "still_active";

interface BazarrProfileItem {
  id: number;
  language: string;
  audio_exclude: string;
  audio_only_include: string;
  hi: string;
  forced: string;
  [key: string]: unknown;
}

interface BazarrLanguageProfile {
  profileId: number;
  name: string;
  cutoff: number | null;
  items: BazarrProfileItem[];
  mustContain: string | string[];
  mustNotContain: string | string[];
  originalFormat: number | null;
  tag?: string | null;
  combine?: unknown;
  plugin_options?: unknown;
  [key: string]: unknown;
}

interface AnnouncementRow {
  action?: string;
  action_token?: string;
  text?: string;
  enabled?: boolean;
}

const REQ_TIMEOUT_MS = 15_000;

async function readBody(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 2000);
  } catch {
    return "";
  }
}

// Bazarr's /api/system/ping goes 200 quickly, but /api/system/settings POSTs
// during the first 30-60s often 500 while the DB migrations finish loading.
// Poll an authenticated endpoint until it returns 200; that is the real signal
// that the app + db + our config.yaml (with its apikey) are fully live.
export async function waitForBazarrApiReady(
  base: string,
  apiKey: string,
  timeoutMs = 120_000,
  intervalMs = 2000,
): Promise<void> {
  const start = Date.now();
  let lastStatus = 0;
  let consecutiveAuthRejections = 0;
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${base}/api/system/status`, {
        headers: { "X-API-KEY": apiKey },
        signal: AbortSignal.timeout(5000),
      });
      if (r.ok) return;
      lastStatus = r.status;
      if (r.status === 401 || r.status === 403) {
        consecutiveAuthRejections += 1;
        if (consecutiveAuthRejections >= 3) {
          throw new Error(
            `Bazarr API rejected the configured key (${consecutiveAuthRejections} consecutive HTTP ${r.status} responses). ` +
              `Check that the api key matches installDir/config/bazarr/config/config.yaml.`,
          );
        }
      } else {
        consecutiveAuthRejections = 0;
      }
    } catch (err) {
      if (consecutiveAuthRejections >= 3) throw err;
      consecutiveAuthRejections = 0;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Bazarr API did not accept the configured key within ${timeoutMs / 1000}s ` +
      `(last HTTP ${lastStatus}). The config.yaml may not have been loaded; ` +
      `check that ${base}/api/system/ping returns 200 and that the api key ` +
      `matches installDir/config/bazarr/config/config.yaml.`,
  );
}

export class BazarrSettingsReadValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BazarrSettingsReadValidationError";
  }
}

function isValidStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

// Fail closed: POST /api/system/settings deletes any language profile omitted
// from languages-profiles and overwrites each profile's items and filter
// fields. Never fall back to defaults on a failed, non-200, or malformed read.
async function fetchExistingProfiles(
  base: string,
  apiKey: string,
): Promise<BazarrLanguageProfile[]> {
  const res = await fetchWithRetry(`${base}/api/system/languages/profiles`, {
    headers: { "X-API-KEY": apiKey },
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
  });
  if (res.status !== 200) {
    throw new Error(
      `Failed to read existing Bazarr language profiles (HTTP ${res.status}); ` +
        `aborting settings update to avoid deleting existing profiles.`,
    );
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new BazarrSettingsReadValidationError(
        `Invalid JSON from /api/system/languages/profiles (${err.message}); aborting settings update.`,
      );
    }
    throw err;
  }
  if (!Array.isArray(body)) {
    throw new BazarrSettingsReadValidationError(
      "Unexpected response from /api/system/languages/profiles (expected array); aborting settings update.",
    );
  }
  const seenIds = new Set<number>();
  for (const row of body) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new BazarrSettingsReadValidationError(
        "Malformed profile entry in /api/system/languages/profiles; aborting settings update.",
      );
    }
    const p = row as Record<string, unknown>;
    if (
      typeof p.profileId !== "number" ||
      !Number.isInteger(p.profileId) ||
      !Number.isFinite(p.profileId)
    ) {
      throw new BazarrSettingsReadValidationError(
        "Malformed profileId in /api/system/languages/profiles; aborting settings update.",
      );
    }
    if (seenIds.has(p.profileId)) {
      throw new BazarrSettingsReadValidationError(
        `Duplicate profileId ${p.profileId} in /api/system/languages/profiles; aborting settings update.`,
      );
    }
    seenIds.add(p.profileId);
    if (typeof p.name !== "string" || p.name.trim().length === 0) {
      throw new BazarrSettingsReadValidationError(
        `Malformed profile name for profileId ${p.profileId} in /api/system/languages/profiles; aborting settings update.`,
      );
    }
    // Validate every destructive round-trip field required by POST /api/system/settings.
    if (
      !Object.prototype.hasOwnProperty.call(p, "cutoff") ||
      (p.cutoff !== null && (typeof p.cutoff !== "number" || !Number.isInteger(p.cutoff)))
    ) {
      throw new BazarrSettingsReadValidationError(
        `Malformed profile cutoff for profileId ${p.profileId} in /api/system/languages/profiles; aborting settings update.`,
      );
    }
    if (
      !Object.prototype.hasOwnProperty.call(p, "mustContain") ||
      !isValidStringArray(p.mustContain)
    ) {
      throw new BazarrSettingsReadValidationError(
        `Malformed profile mustContain for profileId ${p.profileId} in /api/system/languages/profiles; aborting settings update.`,
      );
    }
    if (
      !Object.prototype.hasOwnProperty.call(p, "mustNotContain") ||
      !isValidStringArray(p.mustNotContain)
    ) {
      throw new BazarrSettingsReadValidationError(
        `Malformed profile mustNotContain for profileId ${p.profileId} in /api/system/languages/profiles; aborting settings update.`,
      );
    }
    if (
      !Object.prototype.hasOwnProperty.call(p, "originalFormat") ||
      (p.originalFormat !== null &&
        typeof p.originalFormat !== "boolean" &&
        (typeof p.originalFormat !== "number" || !Number.isInteger(p.originalFormat)))
    ) {
      throw new BazarrSettingsReadValidationError(
        `Malformed profile originalFormat for profileId ${p.profileId} in /api/system/languages/profiles; aborting settings update.`,
      );
    }
    if (
      !Object.prototype.hasOwnProperty.call(p, "tag") ||
      (p.tag !== null && typeof p.tag !== "string")
    ) {
      throw new BazarrSettingsReadValidationError(
        `Malformed profile tag for profileId ${p.profileId} in /api/system/languages/profiles; aborting settings update.`,
      );
    }
    if (
      !Object.prototype.hasOwnProperty.call(p, "combine") ||
      (p.combine !== null && (typeof p.combine !== "object" || Array.isArray(p.combine)))
    ) {
      throw new BazarrSettingsReadValidationError(
        `Malformed profile combine for profileId ${p.profileId} in /api/system/languages/profiles; aborting settings update.`,
      );
    }
    if (!Array.isArray(p.items)) {
      throw new BazarrSettingsReadValidationError(
        `Malformed profile items for profileId ${p.profileId} in /api/system/languages/profiles; aborting settings update.`,
      );
    }
    for (const item of p.items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new BazarrSettingsReadValidationError(
          `Malformed profile item in profileId ${p.profileId}; aborting settings update.`,
        );
      }
      const it = item as Record<string, unknown>;
      if (
        typeof it.id !== "number" ||
        !Number.isInteger(it.id) ||
        typeof it.language !== "string" ||
        it.language.trim().length === 0
      ) {
        throw new BazarrSettingsReadValidationError(
          `Malformed profile item fields in profileId ${p.profileId}; aborting settings update.`,
        );
      }
    }
  }
  return body as BazarrLanguageProfile[];
}

// Fail closed: POST /api/system/settings disables every language omitted from
// languages-enabled. Never fall back to [] on a failed, non-200, or malformed read.
async function fetchExistingEnabledLanguages(
  base: string,
  apiKey: string,
): Promise<string[]> {
  const res = await fetchWithRetry(`${base}/api/system/languages?enabled=true`, {
    headers: { "X-API-KEY": apiKey },
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
  });
  if (res.status !== 200) {
    throw new Error(
      `Failed to read existing Bazarr enabled languages (HTTP ${res.status}); ` +
        `aborting settings update to avoid disabling existing languages.`,
    );
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new BazarrSettingsReadValidationError(
        `Invalid JSON from /api/system/languages (${err.message}); aborting settings update.`,
      );
    }
    throw err;
  }
  if (!Array.isArray(body)) {
    throw new BazarrSettingsReadValidationError(
      "Unexpected response from /api/system/languages (expected array); aborting settings update.",
    );
  }
  if (body.length === 0) {
    throw new BazarrSettingsReadValidationError(
      "Unexpected empty language inventory from /api/system/languages; aborting settings update.",
    );
  }
  const codes: string[] = [];
  for (const row of body) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new BazarrSettingsReadValidationError(
        "Malformed language entry in /api/system/languages; aborting settings update.",
      );
    }
    const r = row as Record<string, unknown>;
    if (
      typeof r.code2 !== "string" ||
      r.code2.trim().length === 0 ||
      typeof r.enabled !== "boolean"
    ) {
      throw new BazarrSettingsReadValidationError(
        "Malformed language entry fields in /api/system/languages; aborting settings update.",
      );
    }
    if (r.enabled) {
      codes.push(r.code2);
    }
  }
  return codes;
}

function buildDefaultItems(languages: string[]): BazarrProfileItem[] {
  // Bazarr+ stores these flags as stringified booleans ("True"/"False") and
  // reads all four during missing-subtitles indexing.
  return languages.map((lang, i) => ({
    id: i + 1,
    language: lang,
    audio_exclude: "False",
    audio_only_include: "False",
    hi: "False",
    forced: "False",
  }));
}

function normalizeSerializeProfile(profile: BazarrLanguageProfile): Record<string, unknown> {
  // Bazarr's GET /api/system/languages/profiles parses mustContain/mustNotContain
  // to arrays, while POST /api/system/settings expects JSON strings for them.
  const out: Record<string, unknown> = {
    profileId: profile.profileId,
    name: profile.name,
    cutoff: profile.cutoff ?? null,
    items: profile.items,
    mustContain:
      typeof profile.mustContain === "string"
        ? profile.mustContain
        : JSON.stringify(profile.mustContain ?? []),
    mustNotContain:
      typeof profile.mustNotContain === "string"
        ? profile.mustNotContain
        : JSON.stringify(profile.mustNotContain ?? []),
    originalFormat: profile.originalFormat ?? null,
    tag: profile.tag ?? null,
  };
  if (profile.combine !== undefined && profile.combine !== null) {
    out.combine = profile.combine;
  }
  if (profile.plugin_options !== undefined && profile.plugin_options !== null) {
    out.plugin_options = profile.plugin_options;
  }
  return out;
}

export async function configureBazarrLanguages(
  opts: BazarrWiringOptions,
): Promise<void> {
  const base = opts.base ?? "http://localhost:6767";
  const requestedLanguages = opts.languages.length > 0 ? opts.languages : ["en"];

  // Gate on the authenticated readiness probe before reading/posting settings.
  await waitForBazarrApiReady(base, opts.apiKey);

  // Preserve any existing user-created profiles and enabled languages.
  // Both reads fail closed so a transient or schema error never wipes user data.
  // Use allSettled so auth/HTTP/network errors always take precedence over
  // schema validation errors regardless of which request settles first.
  const [profilesRes, langsRes] = await Promise.allSettled([
    fetchExistingProfiles(base, opts.apiKey),
    fetchExistingEnabledLanguages(base, opts.apiKey),
  ]);
  const rejected = [profilesRes, langsRes].filter(
    (r): r is PromiseRejectedResult => r.status === "rejected",
  );
  if (rejected.length > 0) {
    const fatal = rejected.find(
      (r) => !(r.reason instanceof BazarrSettingsReadValidationError),
    );
    throw (fatal ?? rejected[0]).reason;
  }
  const existingProfiles = (profilesRes as PromiseFulfilledResult<BazarrLanguageProfile[]>).value;
  const existingEnabledLangs = (langsRes as PromiseFulfilledResult<string[]>).value;

  const mergedEnabledLangs = Array.from(
    new Set([...existingEnabledLangs, ...requestedLanguages]),
  );

  const otherProfiles = existingProfiles.filter((p) => p.profileId !== 1);
  const existingDefault = existingProfiles.find((p) => p.profileId === 1);

  let defaultProfile: BazarrLanguageProfile;
  if (existingDefault) {
    // Keep existing profile 1 customizations (name, cutoff, filters, combine,
    // plugin_options, and existing items) and append only newly requested
    // languages not already present in the profile.
    const existingItems = existingDefault.items;
    const presentLangs = new Set(existingItems.map((it) => it.language));
    let nextId =
      existingItems.reduce((max, it) => Math.max(max, Number(it.id) || 0), 0) + 1;
    const appendedItems = requestedLanguages
      .filter((lang) => !presentLangs.has(lang))
      .map((lang) => ({
        id: nextId++,
        language: lang,
        audio_exclude: "False",
        audio_only_include: "False",
        hi: "False",
        forced: "False",
      }));
    defaultProfile = {
      ...existingDefault,
      items: [...existingItems, ...appendedItems],
    };
  } else {
    defaultProfile = {
      profileId: 1,
      name: `Default (${requestedLanguages.join(", ")})`,
      cutoff: null,
      items: buildDefaultItems(requestedLanguages),
      mustContain: "[]",
      mustNotContain: "[]",
      originalFormat: null,
      tag: null,
    };
  }

  const profilesPayload = [defaultProfile, ...otherProfiles].map(
    normalizeSerializeProfile,
  );

  // POST /api/system/settings is form-encoded with repeated `languages-enabled`
  // and a single JSON string for `languages-profiles`.
  const form = new URLSearchParams();
  for (const lang of mergedEnabledLangs) form.append("languages-enabled", lang);
  form.append("languages-profiles", JSON.stringify(profilesPayload));

  const res = await withRetry(() =>
    fetch(`${base}/api/system/settings`, {
      method: "POST",
      headers: {
        "X-API-KEY": opts.apiKey,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    }),
  );
  if (!res.ok) {
    throw new Error(
      `Bazarr settings update failed: HTTP ${res.status}\n${await readBody(res)}`,
    );
  }
}

const ACTION_TOKEN_HEX_RE = /^[0-9a-f]{32}$/i;

export async function findLegacyTranslatorNotice(
  base: string,
  apiKey: string,
  timeoutMs = REQ_TIMEOUT_MS,
): Promise<{ token: string; text: string } | null> {
  const res = await fetch(`${base}/api/system/announcements`, {
    headers: { "X-API-KEY": apiKey },
    signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
  });
  if (res.status !== 200) {
    throw new Error(`GET /api/system/announcements returned HTTP ${res.status}`);
  }
  const body = (await res.json()) as { data?: unknown };
  if (!body || !Array.isArray(body.data)) {
    throw new Error("GET /api/system/announcements returned an invalid payload");
  }
  // Validate every announcement row across the entire payload before returning
  // either a confirmation notice or null, so malformed objects never look empty.
  let found: { token: string; text: string } | null = null;
  for (const raw of body.data) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("GET /api/system/announcements returned a malformed announcement row");
    }
    const row = raw as Record<string, unknown>;
    if (typeof row.text !== "string") {
      throw new Error("GET /api/system/announcements returned a row without valid text");
    }
    if (
      row.action !== undefined &&
      row.action !== null &&
      (typeof row.action !== "string" || row.action.trim().length === 0)
    ) {
      throw new Error("GET /api/system/announcements returned a row with invalid action type");
    }
    if (row.action === "confirm_legacy_translator_stopped") {
      if (row.text.trim().length === 0) {
        throw new Error(
          "GET /api/system/announcements returned confirm_legacy_translator_stopped with empty text",
        );
      }
      if (typeof row.action_token !== "string" || !ACTION_TOKEN_HEX_RE.test(row.action_token)) {
        throw new Error(
          "GET /api/system/announcements returned confirm_legacy_translator_stopped with invalid action_token",
        );
      }
      if (!found) {
        found = { token: row.action_token, text: row.text };
      }
    }
  }
  return found;
}

// When upgrading a pre-2.8 arrstack install whose legacy ai-subtitle-translator
// sidecar was verified owned and removed by this Compose project, Bazarr+ 2.8+'s
// legacy_drain watcher pauses in-process AI translation until confirmation is
// posted. Polls within a single strict total deadline when pollTimeoutMs > 0 in
// case the drain watcher has not emitted the notice yet on first boot.
export async function confirmLegacyTranslatorStopped(
  opts: LegacyTranslatorConfirmOptions,
): Promise<LegacyTranslatorConfirmResult> {
  const base = opts.base ?? "http://localhost:6767";
  const log = opts.log ?? (() => {});
  const pollTimeoutMs = opts.pollTimeoutMs ?? 0;
  const pollIntervalMs = opts.pollIntervalMs ?? 2000;

  let notice: { token: string; text: string } | null = null;
  const deadline = pollTimeoutMs > 0 ? Date.now() + pollTimeoutMs : null;

  if (deadline === null) {
    notice = await findLegacyTranslatorNotice(base, opts.apiKey, REQ_TIMEOUT_MS);
  } else {
    // Reserve up to 6s inside the total deadline for the confirmation POST
    // (Bazarr+'s confirm() probes the sidecar for up to 5s) so a late notice
    // never starves the POST while keeping total runtime within pollTimeoutMs.
    const postReserveMs = Math.min(6_000, Math.floor(pollTimeoutMs / 2));
    const pollStopAt = deadline - postReserveMs;
    let lastError: Error | null = null;
    let hadReadError = false;

    while (!notice) {
      const remaining = pollStopAt - Date.now();
      if (remaining <= 0) break;

      try {
        notice = await findLegacyTranslatorNotice(
          base,
          opts.apiKey,
          Math.min(REQ_TIMEOUT_MS, remaining),
        );
        if (notice) break;
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        // Fail fast on authentication errors rather than spinning until deadline.
        if (/\bHTTP (401|403)\b/.test(e.message)) {
          throw e;
        }
        hadReadError = true;
        lastError = e;
      }
      const sleepMs = Math.min(pollIntervalMs, pollStopAt - Date.now());
      if (sleepMs <= 0) break;
      await new Promise((r) => setTimeout(r, sleepMs));
    }
    // Require an uninterrupted clean polling window before returning "none"
    // so callers never clear a pending flag after transient 5xx/network errors.
    if (!notice && hadReadError) {
      throw lastError ?? new Error("Bazarr announcement polling failed during confirmation window");
    }
  }
  if (!notice) return "none";

  let postTimeoutMs = REQ_TIMEOUT_MS;
  if (deadline !== null) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error("Bazarr legacy-translator confirmation exceeded its total deadline before POST");
    }
    postTimeoutMs = Math.min(REQ_TIMEOUT_MS, remaining);
  }

  const form = new URLSearchParams({ notice: notice.token });
  const res = await fetch(`${base}/api/system/announcements/legacy-translator-stopped`, {
    method: "POST",
    headers: {
      "X-API-KEY": opts.apiKey,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
    signal: AbortSignal.timeout(Math.max(1, postTimeoutMs)),
  });

  if (res.status === 204) {
    log("Confirmed legacy ai-subtitle-translator sidecar stopped; in-process AI translation resumed");
    return "confirmed";
  }
  if (res.status === 409) {
    log(
      "Bazarr+ reports the legacy translator may still be active; confirm in the Bazarr+ UI once stopped",
    );
    return "still_active";
  }
  throw new Error(
    `Bazarr legacy-translator confirmation failed: HTTP ${res.status}\n${await readBody(res)}`,
  );
}

export interface BazarrSportarrWiringOptions {
  bazarrApiKey: string;
  sportarrApiKey: string;
  base?: string;
  sportarrHost?: string;
  sportarrPort?: number;
}

export type BazarrSportarrWiringResult = "configured" | "exists";

// Registers Sportarr as a native Bazarr+ arr instance (POST /api/system/arr-instances)
// and enables settings.general.use_sportarr (POST /api/system/settings). Idempotent:
// if any Sportarr instance is already registered in Bazarr+, leave user settings intact.
export async function configureBazarrSportarr(
  opts: BazarrSportarrWiringOptions,
): Promise<BazarrSportarrWiringResult> {
  const base = opts.base ?? "http://localhost:6767";
  const sportarrHost = opts.sportarrHost ?? "sportarr";
  const sportarrPort = opts.sportarrPort ?? 1867;

  await waitForBazarrApiReady(base, opts.bazarrApiKey);

  const listRes = await fetchWithRetry(`${base}/api/system/arr-instances?kind=sportarr`, {
    headers: { "X-API-KEY": opts.bazarrApiKey },
  });
  if (!listRes.ok) {
    throw new Error(
      `Bazarr GET /api/system/arr-instances?kind=sportarr failed: HTTP ${listRes.status}\n${await readBody(listRes)}`,
    );
  }
  const existing = (await listRes.json()) as unknown;
  if (Array.isArray(existing) && existing.length > 0) {
    return "exists";
  }

  const createRes = await fetchWithRetry(`${base}/api/system/arr-instances`, {
    method: "POST",
    headers: {
      "X-API-KEY": opts.bazarrApiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      kind: "sportarr",
      name: "Sportarr",
      ip: sportarrHost,
      port: sportarrPort,
      base_url: "",
      ssl: false,
      verify_ssl: false,
      api_key: opts.sportarrApiKey,
      enabled: true,
      is_default: true,
    }),
  });
  if (createRes.status === 409) {
    return "exists";
  }
  if (!createRes.ok) {
    throw new Error(
      `Bazarr POST /api/system/arr-instances (sportarr) failed: HTTP ${createRes.status}\n${await readBody(createRes)}`,
    );
  }

  const enableForm = new URLSearchParams({
    "settings-general-use_sportarr": "true",
  });
  const enableRes = await fetchWithRetry(`${base}/api/system/settings`, {
    method: "POST",
    headers: {
      "X-API-KEY": opts.bazarrApiKey,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: enableForm.toString(),
  });
  if (!enableRes.ok) {
    throw new Error(
      `Bazarr POST /api/system/settings (use_sportarr) failed: HTTP ${enableRes.status}\n${await readBody(enableRes)}`,
    );
  }

  return "configured";
}
