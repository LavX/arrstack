import { withRetry } from "../lib/retry.js";

interface AppField {
  name: string;
  value: string | number | number[];
}

interface AppDefinition {
  name: string;
  implementation: string;
  configContract: string;
  syncLevel: "fullSync" | "addOnly" | "disabled";
  fields: AppField[];
}

const RADARR_SYNC_CATEGORIES = [2000, 2010, 2020, 2030, 2040, 2045, 2050, 2060, 2070, 2080];
const SONARR_SYNC_CATEGORIES = [5030, 5040, 5045, 5090];
// Sportarr documents using Prowlarr's Sonarr application profile with TV/Sport
// (5060) and TV HD/UHD categories until native Sportarr app support ships.
const SPORTARR_SYNC_CATEGORIES = [5000, 5030, 5040, 5045, 5060];

function buildSonarrApp(prowlarrUrl: string, apiKey: string): AppDefinition {
  return {
    name: "Sonarr",
    implementation: "Sonarr",
    configContract: "SonarrSettings",
    // Prowlarr requires syncLevel on POST /api/v1/applications.
    // fullSync pushes indexers to the app automatically.
    syncLevel: "fullSync",
    fields: [
      { name: "prowlarrUrl", value: prowlarrUrl },
      { name: "baseUrl", value: "http://sonarr:8989" },
      { name: "apiKey", value: apiKey },
      { name: "syncCategories", value: SONARR_SYNC_CATEGORIES },
    ],
  };
}

function buildRadarrApp(prowlarrUrl: string, apiKey: string): AppDefinition {
  return {
    name: "Radarr",
    implementation: "Radarr",
    configContract: "RadarrSettings",
    syncLevel: "fullSync",
    fields: [
      { name: "prowlarrUrl", value: prowlarrUrl },
      { name: "baseUrl", value: "http://radarr:7878" },
      { name: "apiKey", value: apiKey },
      { name: "syncCategories", value: RADARR_SYNC_CATEGORIES },
    ],
  };
}

function buildSportarrApp(prowlarrUrl: string, apiKey: string): AppDefinition {
  return {
    name: "Sportarr",
    implementation: "Sonarr",
    configContract: "SonarrSettings",
    syncLevel: "fullSync",
    fields: [
      { name: "prowlarrUrl", value: prowlarrUrl },
      { name: "baseUrl", value: "http://sportarr:1867" },
      { name: "apiKey", value: apiKey },
      { name: "syncCategories", value: SPORTARR_SYNC_CATEGORIES },
    ],
  };
}

async function upsertApp(
  app: AppDefinition,
  existingApps: Array<{ id: number; name: string }>,
  headers: Record<string, string>,
  baseUrl: string
): Promise<void> {
  const existing = existingApps.find((a) => a.name === app.name);
  const body = JSON.stringify(app);

  if (existing) {
    const res = await withRetry(() =>
      fetch(`${baseUrl}/api/v1/applications/${existing.id}`, {
        method: "PUT",
        headers,
        body,
      })
    );
    if (res.status !== 200 && res.status !== 202) {
      throw new Error(
        `Failed to update application "${app.name}": HTTP ${res.status}`
      );
    }
  } else {
    const res = await withRetry(() =>
      fetch(`${baseUrl}/api/v1/applications`, {
        method: "POST",
        headers,
        body,
      })
    );
    if (res.status !== 201 && res.status !== 200) {
      throw new Error(
        `Failed to add application "${app.name}": HTTP ${res.status}`
      );
    }
  }
}

async function triggerIndexerSync(
  headers: Record<string, string>,
  baseUrl: string
): Promise<void> {
  const body = JSON.stringify({ name: "ApplicationIndexerSync" });
  const res = await withRetry(() =>
    fetch(`${baseUrl}/api/v1/command`, {
      method: "POST",
      headers,
      body,
    })
  );
  if (res.status !== 201 && res.status !== 200) {
    throw new Error(`Failed to trigger ApplicationIndexerSync: HTTP ${res.status}`);
  }
}

export async function registerProwlarrApps(
  prowlarrKey: string,
  sonarrKey: string,
  radarrKey: string,
  baseUrl = "http://localhost:9696",
  sportarrKey = "",
): Promise<void> {
  const headers = {
    "X-Api-Key": prowlarrKey,
    "Content-Type": "application/json",
  };

  const listRes = await withRetry(() =>
    fetch(`${baseUrl}/api/v1/applications`, { headers })
  );
  if (!listRes.ok) {
    throw new Error(`Failed to list applications: HTTP ${listRes.status}`);
  }
  const existingApps = (await listRes.json()) as Array<{ id: number; name: string }>;

  // prowlarrUrl is validated by Prowlarr from Sonarr/Radarr/Sportarr's perspective,
  // so it must resolve from inside those containers. Use the docker service
  // name, not localhost. baseUrl (the installer's outbound target) stays as-is.
  const prowlarrUrl = "http://prowlarr:9696";
  const sonarrApp = buildSonarrApp(prowlarrUrl, sonarrKey);
  const radarrApp = buildRadarrApp(prowlarrUrl, radarrKey);

  await upsertApp(sonarrApp, existingApps, headers, baseUrl);
  await upsertApp(radarrApp, existingApps, headers, baseUrl);
  if (sportarrKey) {
    const sportarrApp = buildSportarrApp(prowlarrUrl, sportarrKey);
    await upsertApp(sportarrApp, existingApps, headers, baseUrl);
  }

  await triggerIndexerSync(headers, baseUrl);
}
