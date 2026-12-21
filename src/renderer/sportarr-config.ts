export interface SportarrConfigOptions {
  apiKey: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// Minimal initial config.xml for Sportarr. Sportarr reads its API key from
// /config/config.xml via XmlSerializer (not from an environment variable), and
// also persists user credentials (PasswordHash/PasswordSalt) plus host/media
// settings in this same file. Only write this on first install when no
// config.xml exists yet; post-install wiring then enables Forms auth via
// PUT /api/settings.
export function renderSportarrConfig(opts: SportarrConfigOptions): string {
  return [
    "<Config>",
    `  <ApiKey>${escapeXml(opts.apiKey)}</ApiKey>`,
    "  <Port>1867</Port>",
    "  <AuthenticationMethod>None</AuthenticationMethod>",
    "  <AuthenticationRequired>DisabledForLocalAddresses</AuthenticationRequired>",
    "  <UrlBase></UrlBase>",
    "</Config>",
    "",
  ].join("\n");
}

// Read the persisted <ApiKey> from an existing Sportarr config.xml so
// reconfigure, resume, and update reuse the live key without overwriting
// Sportarr's stored settings or password hash.
export function readExistingSportarrApiKey(xml: string): string | undefined {
  const match = xml.match(/<ApiKey>([^<]+)<\/ApiKey>/i);
  const raw = match?.[1]?.trim();
  return raw ? raw : undefined;
}
