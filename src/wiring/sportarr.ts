import { fetchWithRetry, withRetry } from "../lib/retry.js";

// Sportarr API wiring:
// - Auth seeding via GET/PUT /api/settings (updates config.xml PBKDF2 hash +
//   syncs SecuritySettings to SQLite).
// - Root folders via GET/POST /api/rootfolder.
// - qBittorrent download client via GET/POST/PUT /api/downloadclient
//   (DownloadClientType.QBittorrent = 0).
// All endpoints accept the X-Api-Key header backed by /config/config.xml.

export interface SportarrAuthOptions {
  apiKey: string;
  username: string;
  password: string;
  baseUrl?: string;
}

export type SeedSportarrAdminResult = "seeded" | "exists";

export interface SportarrConfigWiringOptions {
  rootFolder: string;
  extraFolders: string[];
  qbitUser: string;
  qbitPass: string;
  category?: string;
  qbitHost?: string;
  baseUrl?: string;
}

const QBITTORRENT_CLIENT_TYPE = 0;

async function readBody(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 400);
  } catch {
    return "";
  }
}

export async function seedSportarrAdmin(
  opts: SportarrAuthOptions,
): Promise<SeedSportarrAdminResult> {
  const baseUrl = opts.baseUrl ?? "http://localhost:1867";
  const settingsUrl = `${baseUrl}/api/settings`;
  const headers = {
    "X-Api-Key": opts.apiKey,
    "Content-Type": "application/json",
  };

  const getRes = await fetchWithRetry(settingsUrl, {
    headers: { "X-Api-Key": opts.apiKey },
  });
  if (!getRes.ok) {
    throw new Error(
      `sportarr: GET ${settingsUrl} failed: HTTP ${getRes.status}\n${await readBody(getRes)}`,
    );
  }

  const current = (await getRes.json()) as Record<string, unknown>;
  let security: Record<string, unknown> = {};
  if (typeof current.securitySettings === "string" && current.securitySettings.trim()) {
    try {
      const parsed = JSON.parse(current.securitySettings);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        security = parsed as Record<string, unknown>;
      }
    } catch {
      throw new Error("sportarr: GET /api/settings returned invalid securitySettings JSON");
    }
  }

  // Any existing user with auth enabled wins. Do not overwrite credentials
  // that the user already configured or changed in the UI.
  const existingUser = typeof security.username === "string" ? security.username.trim() : "";
  const existingMethod =
    typeof security.authenticationMethod === "string"
      ? security.authenticationMethod.toLowerCase()
      : "none";
  if (existingUser && existingMethod !== "none") {
    return "exists";
  }

  const nextSecurity = {
    ...security,
    authenticationMethod: "forms",
    authenticationRequired: "enabled",
    username: opts.username,
    password: opts.password,
  };

  const updated = {
    ...current,
    securitySettings: JSON.stringify(nextSecurity),
  };

  const putRes = await fetchWithRetry(settingsUrl, {
    method: "PUT",
    headers,
    body: JSON.stringify(updated),
  });
  if (putRes.status !== 200 && putRes.status !== 202) {
    throw new Error(
      `sportarr: PUT ${settingsUrl} failed: HTTP ${putRes.status}\n${await readBody(putRes)}`,
    );
  }
  return "seeded";
}

function isQbitClient(client: { type?: unknown }): boolean {
  if (client.type === QBITTORRENT_CLIENT_TYPE) return true;
  if (typeof client.type === "string" && client.type.toLowerCase() === "qbittorrent") return true;
  return false;
}

export async function configureSportarr(
  apiKey: string,
  opts: SportarrConfigWiringOptions,
): Promise<void> {
  const base = opts.baseUrl ?? "http://localhost:1867";
  const qbitHost = opts.qbitHost ?? "qbittorrent";
  const category = opts.category ?? "sportarr";
  const headers = {
    "X-Api-Key": apiKey,
    "Content-Type": "application/json",
  };

  // 1. Configure root folders
  const rfRes = await withRetry(() => fetch(`${base}/api/rootfolder`, { headers }));
  if (!rfRes.ok) {
    throw new Error(`sportarr: GET /api/rootfolder failed: ${rfRes.status}`);
  }
  const existingFolders = (await rfRes.json()) as Array<{ path: string }>;
  const existingPaths = new Set(existingFolders.map((f) => f.path));

  const foldersToAdd = [opts.rootFolder, ...opts.extraFolders].filter(
    (p) => !existingPaths.has(p),
  );

  for (const path of foldersToAdd) {
    const addRes = await withRetry(() =>
      fetch(`${base}/api/rootfolder`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path }),
      }),
    );
    if (!addRes.ok) {
      throw new Error(
        `sportarr: POST /api/rootfolder for "${path}" failed: ${addRes.status}`,
      );
    }
  }

  // 2. Configure qBittorrent download client
  const dcRes = await withRetry(() => fetch(`${base}/api/downloadclient`, { headers }));
  if (!dcRes.ok) {
    throw new Error(`sportarr: GET /api/downloadclient failed: ${dcRes.status}`);
  }
  const existingClients = (await dcRes.json()) as Array<{
    id: number;
    name: string;
    type: number | string;
    host: string;
    port: number;
    username?: string;
    password?: string;
    category?: string;
    useSsl?: boolean;
    enabled?: boolean;
    priority?: number;
    [key: string]: unknown;
  }>;

  const existing = existingClients.find(isQbitClient);
  if (existing) {
    if (existing.host === qbitHost) return;
    const updated = {
      ...existing,
      host: qbitHost,
      username: opts.qbitUser,
      password: opts.qbitPass,
    };
    const putRes = await withRetry(() =>
      fetch(`${base}/api/downloadclient/${existing.id}`, {
        method: "PUT",
        headers,
        body: JSON.stringify(updated),
      }),
    );
    if (!putRes.ok) {
      throw new Error(
        `sportarr: PUT /api/downloadclient/${existing.id} failed: ${putRes.status}`,
      );
    }
    return;
  }

  const clientPayload = {
    name: "qBittorrent",
    type: QBITTORRENT_CLIENT_TYPE,
    host: qbitHost,
    port: 8080,
    username: opts.qbitUser,
    password: opts.qbitPass,
    urlBase: "",
    category,
    useSsl: false,
    disableSslCertificateValidation: false,
    enabled: true,
    priority: 1,
    initialState: 0,
    sequentialDownload: false,
    firstAndLastFirst: false,
    removeCompletedDownloads: false,
    removeFailedDownloads: true,
  };

  const addDcRes = await withRetry(() =>
    fetch(`${base}/api/downloadclient`, {
      method: "POST",
      headers,
      body: JSON.stringify(clientPayload),
    }),
  );
  if (!addDcRes.ok) {
    throw new Error(`sportarr: POST /api/downloadclient failed: ${addDcRes.status}`);
  }
}
