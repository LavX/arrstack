import { describe, expect, test, afterEach } from "bun:test";
import {
  configureBazarrProviderHub,
  providerHubTargets,
} from "../../src/wiring/bazarr-providerhub";

const FLARE = "http://flaresolverr:8191/v1";
const IDS = ["opensubtitles", "embeddedsubtitles", "yifysubtitles", "opensubtitlescom", "addic7ed"];

function fakeCatalog(opts: { canonical?: boolean } = {}) {
  const canonical = opts.canonical ?? true;
  return {
    sources: {},
    entries: IDS.map((id) =>
      canonical
        ? {
            source: "official",
            provider_id: id,
            version: "1.0.0",
            manifest: { provider_id: id },
          }
        : { provider_id: id, manifest: { provider_id: id } },
    ),
  };
}

// Stateful fake of the Bazarr+ 2.8+ Subtitle Hub API:
// - POST /api/system/account (action=login) issues a session cookie.
// - POST /api/system/account/confirm marks that session confirmed.
// - POST /api/provider-hub/installations enforces @require_password_confirmation
//   when requireConfirm is true, returns 202 { job_id }, and marks the provider
//   active so waitForInstalled sees it on GET /api/provider-hub/providers.
function makeStatefulFetch(
  opts: {
    preinstalled?: string[];
    removed?: string[];
    installThrows?: boolean;
    statusFailsTimes?: number;
    requireConfirm?: boolean;
    canonicalCatalog?: boolean;
  } = {},
) {
  const states = new Map<string, string>();
  for (const id of opts.preinstalled ?? []) states.set(id, "active");
  for (const id of opts.removed ?? []) states.set(id, "removed");
  const calls: Array<{ method: string; url: string; body?: any; headers?: Record<string, string> }> = [];
  let statusCalls = 0;
  let loggedIn = false;
  let confirmed = false;

  const fetchFn = async (url: any, init: any = {}) => {
    const u = String(url);
    const method = init.method ?? "GET";
    const headers = (init.headers ?? {}) as Record<string, string>;
    let body: any;
    if (typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ method, url: u, body, headers });

    if (u.endsWith("/api/system/status")) {
      statusCalls += 1;
      const ready = statusCalls > (opts.statusFailsTimes ?? 0);
      return new Response(ready ? "{}" : "migrating", { status: ready ? 200 : 500 });
    }
    if (u.endsWith("/api/system/account")) {
      const params = new URLSearchParams(String(init.body ?? ""));
      if (params.get("action") === "login" && params.get("username") === "admin" && params.get("password") === "pw") {
        loggedIn = true;
        return new Response(null, {
          status: 204,
          headers: { "Set-Cookie": "session=sess123; HttpOnly; Path=/; SameSite=Lax" },
        });
      }
      return new Response("Authentication failed", { status: 403 });
    }
    if (u.endsWith("/api/system/account/confirm")) {
      const cookie = headers.Cookie ?? headers.cookie ?? "";
      const params = new URLSearchParams(String(init.body ?? ""));
      if (loggedIn && cookie.includes("session=sess123") && params.get("password") === "pw") {
        confirmed = true;
        return new Response(null, {
          status: 204,
          headers: { "Set-Cookie": "session=sess123_confirmed; HttpOnly; Path=/" },
        });
      }
      return new Response("Authentication failed", { status: 403 });
    }
    if (u.endsWith("/provider-hub/catalog")) {
      return new Response(JSON.stringify(fakeCatalog({ canonical: opts.canonicalCatalog })), {
        status: 200,
      });
    }
    if (u.endsWith("/provider-hub/providers")) {
      const data = [...states.entries()].map(([provider_id, state]) => ({ provider_id, state }));
      return new Response(JSON.stringify({ data }), { status: 200 });
    }
    if (u.endsWith("/provider-hub/installations")) {
      if (opts.installThrows) throw new Error("network boom");
      if (opts.requireConfirm) {
        const cookie = headers.Cookie ?? headers.cookie ?? "";
        if (!confirmed || !cookie.includes("session=sess123_confirmed")) {
          return new Response(
            JSON.stringify({ code: "confirm_password", auth_type: "form" }),
            { status: 403 },
          );
        }
      }
      const id = body.provider_id ?? body.manifest?.provider_id;
      states.set(id, "active");
      return new Response(JSON.stringify({ job_id: 42 }), { status: 202 });
    }
    // PATCH /provider-hub/providers/<id>
    return new Response("{}", { status: 200 });
  };
  return { fetchFn, calls };
}

describe("providerHubTargets", () => {
  test("is the migrated set; podnapisi absent; opensubtitles carries flaresolverr_url when set", () => {
    const t = providerHubTargets(FLARE);
    expect(t.map((x) => x.id)).toEqual(IDS);
    expect(t.map((x) => x.id)).not.toContain("podnapisi");
    expect(t.find((x) => x.id === "opensubtitles")!.config).toEqual({ flaresolverr_url: FLARE });
  });

  test("omits opensubtitles config when flaresolverrUrl is empty so custom settings are preserved", () => {
    const t = providerHubTargets("");
    expect(t.find((x) => x.id === "opensubtitles")!.config).toBeUndefined();
  });
});

describe("configureBazarrProviderHub", () => {
  const orig = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = orig;
  });

  test("confirms password and installs each provider using canonical source/provider_id/version payload", async () => {
    const { fetchFn, calls } = makeStatefulFetch({ requireConfirm: true });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      username: "admin",
      password: "pw",
      flaresolverrUrl: FLARE,
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });

    // Logged in and confirmed password once, reused across all 5 installs.
    expect(calls.filter((c) => c.url.endsWith("/api/system/account"))).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith("/api/system/account/confirm"))).toHaveLength(1);

    const installs = calls.filter((c) => c.method === "POST" && c.url.endsWith("/installations"));
    expect(installs).toHaveLength(5);
    expect(installs[0].body).toEqual({
      source: "official",
      provider_id: "opensubtitles",
      version: "1.0.0",
    });
    expect(installs[0].headers?.Cookie).toContain("session=sess123_confirmed");

    const osPatch = calls.find((c) => c.method === "PATCH" && c.url.endsWith("/providers/opensubtitles"));
    expect(osPatch?.body).toEqual({ enabled: true, config: { flaresolverr_url: FLARE } });
    const emb = calls.find((c) => c.method === "PATCH" && c.url.endsWith("/providers/embeddedsubtitles"));
    expect(emb?.body).toEqual({ enabled: true });
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(5);
  });

  test("skips login, confirmation, and install POSTs when all providers are already active (Bazarr 2.8+ seeded boot)", async () => {
    const { fetchFn, calls } = makeStatefulFetch({ preinstalled: IDS, requireConfirm: true });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      username: "admin",
      password: "pw",
      flaresolverrUrl: FLARE,
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });

    expect(calls.filter((c) => c.url.endsWith("/api/system/account"))).toHaveLength(0);
    expect(calls.filter((c) => c.url.endsWith("/api/system/account/confirm"))).toHaveLength(0);
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/installations"))).toHaveLength(0);
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(5);
  });

  test("reinstalls providers whose row is in 'removed' state instead of treating them as installed", async () => {
    const { fetchFn, calls } = makeStatefulFetch({
      preinstalled: IDS.slice(1),
      removed: ["opensubtitles"],
      requireConfirm: true,
    });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      username: "admin",
      password: "pw",
      flaresolverrUrl: FLARE,
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });

    const installs = calls.filter((c) => c.method === "POST" && c.url.endsWith("/installations"));
    expect(installs).toHaveLength(1);
    expect(installs[0].body.provider_id).toBe("opensubtitles");
  });

  test("falls back to { manifest } payload for older catalogs lacking source/version", async () => {
    const { fetchFn, calls } = makeStatefulFetch({ canonicalCatalog: false });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      flaresolverrUrl: FLARE,
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });

    const installs = calls.filter((c) => c.method === "POST" && c.url.endsWith("/installations"));
    expect(installs).toHaveLength(5);
    expect(installs[0].body).toEqual({ manifest: { provider_id: "opensubtitles" } });
  });

  test("skips install for an already-installed provider (idempotent), still enables it", async () => {
    const { fetchFn, calls } = makeStatefulFetch({ preinstalled: ["opensubtitles"] });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      flaresolverrUrl: FLARE,
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });

    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/installations"))).toHaveLength(4);
    expect(calls.some((c) => c.method === "PATCH" && c.url.endsWith("/providers/opensubtitles"))).toBe(true);
  });

  test("a per-provider failure warns and does not throw", async () => {
    const warnings: string[] = [];
    const { fetchFn } = makeStatefulFetch({ installThrows: true });
    globalThis.fetch = fetchFn as any;

    await expect(
      configureBazarrProviderHub({
        apiKey: "K",
        flaresolverrUrl: FLARE,
        base: "http://bz.test",
        pollTimeoutMs: 30,
        pollIntervalMs: 5,
        log: (m) => warnings.push(m),
      }),
    ).resolves.toBeUndefined();
    expect(warnings.some((w) => w.toLowerCase().includes("opensubtitles"))).toBe(true);
    expect(warnings.length).toBeGreaterThanOrEqual(5);
  });

  test("waits out Bazarr's post-restart HTTP 500 window instead of silently no-opping", async () => {
    const warnings: string[] = [];
    const { fetchFn, calls } = makeStatefulFetch({ statusFailsTimes: 2 });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      flaresolverrUrl: FLARE,
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
      readyIntervalMs: 5,
      log: (m) => warnings.push(m),
    });

    expect(calls.filter((c) => c.url.endsWith("/api/system/status"))).toHaveLength(3);
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/installations"))).toHaveLength(5);
    expect(warnings.some((w) => w.includes("not in the catalog"))).toBe(false);
  });
});
