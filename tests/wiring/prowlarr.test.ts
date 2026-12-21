import { test, expect, afterEach } from "bun:test";
import { PUBLIC_INDEXERS, addProwlarrIndexers } from "../../src/wiring/prowlarr-indexers.js";
import { registerProwlarrApps } from "../../src/wiring/prowlarr-apps.js";

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
});

test("PUBLIC_INDEXERS has 8 entries with required fields", () => {
  expect(PUBLIC_INDEXERS).toHaveLength(8);
  for (const indexer of PUBLIC_INDEXERS) {
    expect(typeof indexer.name).toBe("string");
    expect(indexer.name.length).toBeGreaterThan(0);
    expect(typeof indexer.implementation).toBe("string");
    expect(typeof indexer.configContract).toBe("string");
    expect(Array.isArray(indexer.fields)).toBe(true);
    expect(indexer.fields.length).toBeGreaterThan(0);
  }
});

test("each PUBLIC_INDEXER uses Cardigann implementation with a definitionFile field", () => {
  for (const indexer of PUBLIC_INDEXERS) {
    expect(indexer.implementation).toBe("Cardigann");
    expect(indexer.configContract).toBe("CardigannSettings");
    const defField = indexer.fields.find((f) => f.name === "definitionFile");
    expect(defField).toBeDefined();
    expect(typeof defField?.value).toBe("string");
  }
});

test("addProwlarrIndexers is exported as async function", () => {
  expect(typeof addProwlarrIndexers).toBe("function");
  // Verify it returns a Promise (i.e. it's async) by checking the constructor name
  const result = addProwlarrIndexers("dummy-key", undefined, "http://localhost:9696");
  expect(result).toBeInstanceOf(Promise);
  // Avoid unhandled rejection from the dummy call
  result.catch(() => {});
});

test("registerProwlarrApps is exported as async function", () => {
  expect(typeof registerProwlarrApps).toBe("function");
  const result = registerProwlarrApps("pk", "sk", "rk", "http://localhost:9696");
  expect(result).toBeInstanceOf(Promise);
  result.catch(() => {});
});

test("registerProwlarrApps registers Sportarr via Sonarr profile when sportarrKey is provided", async () => {
  const postedApps: any[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    if (u.endsWith("/api/v1/applications") && method === "GET") {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.endsWith("/api/v1/applications") && method === "POST") {
      postedApps.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: postedApps.length }), { status: 201 });
    }
    if (u.endsWith("/api/v1/command") && method === "POST") {
      return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    }
    return new Response("not found", { status: 404 });
  }) as any;

  await registerProwlarrApps("pk", "sk", "rk", "http://prowlarr.test", "sp-key");
  expect(postedApps.map((a) => a.name)).toEqual(["Sonarr", "Radarr", "Sportarr"]);
  const sportarr = postedApps.find((a) => a.name === "Sportarr");
  expect(sportarr.implementation).toBe("Sonarr");
  expect(sportarr.configContract).toBe("SonarrSettings");
  expect(sportarr.fields).toContainEqual({ name: "baseUrl", value: "http://sportarr:1867" });
  expect(sportarr.fields).toContainEqual({ name: "apiKey", value: "sp-key" });
  expect(sportarr.fields.find((f: any) => f.name === "syncCategories")?.value).toContain(5060);
});

test("registerProwlarrApps omits Sportarr when sportarrKey is empty", async () => {
  const postedApps: any[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    if (u.endsWith("/api/v1/applications") && method === "GET") {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.endsWith("/api/v1/applications") && method === "POST") {
      postedApps.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: postedApps.length }), { status: 201 });
    }
    if (u.endsWith("/api/v1/command") && method === "POST") {
      return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    }
    return new Response("not found", { status: 404 });
  }) as any;

  await registerProwlarrApps("pk", "sk", "rk", "http://prowlarr.test");
  expect(postedApps.map((a) => a.name)).toEqual(["Sonarr", "Radarr"]);
});
