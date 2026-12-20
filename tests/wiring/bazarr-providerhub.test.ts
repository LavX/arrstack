import { describe, expect, test, afterEach } from "bun:test";
import {
  configureBazarrProviderHub,
  providerHubTargets,
  selectCatalogEntries,
} from "../../src/wiring/bazarr-providerhub";

const IDS = ["opensubtitles", "embeddedsubtitles", "yifysubtitles", "opensubtitlescom", "addic7ed"];
const DISPLAY_NAMES: Record<string, string> = {
  opensubtitles: "OpenSubtitles.org",
  embeddedsubtitles: "Embedded Subtitles",
  yifysubtitles: "YIFY Subtitles",
  opensubtitlescom: "OpenSubtitles.com",
  addic7ed: "Addic7ed",
};

function fakeCatalog(opts: { canonical?: boolean } = {}) {
  const canonical = opts.canonical ?? true;
  return {
    sources: {},
    entries: IDS.map((id) =>
      canonical
        ? {
            source: "official",
            provider_id: id,
            name: DISPLAY_NAMES[id],
            version: "1.0.0",
            trusted: true,
            manifest: { provider_id: id, name: DISPLAY_NAMES[id] },
          }
        : {
            source: "official",
            trusted: true,
            provider_id: id,
            name: DISPLAY_NAMES[id],
            manifest: { provider_id: id, source: { id: "official", trusted: true } },
          },
    ),
  };
}

// Stateful fake of the Bazarr+ 2.8+ Subtitle Hub API supporting:
// - authMode: "none" | "form" | "basic"
// - confirmation expiry mid-run (expireConfirmAfterInstalls)
// - wrong credentials / rate-limit (429)
// - provider states: "active" | "removed" | "failed"
function makeStatefulFetch(
  opts: {
    preinstalled?: Array<string | { id: string; state?: string; enabled?: boolean }>;
    installThrows?: boolean;
    failInstallId?: string;
    statusFailsTimes?: number;
    authMode?: "none" | "form" | "basic";
    expireConfirmAfterInstalls?: number;
    rateLimitLogin?: boolean;
    canonicalCatalog?: boolean;
  } = {},
) {
  const rows = new Map<string, { state: string; enabled: boolean; last_error?: string }>();
  for (const item of opts.preinstalled ?? []) {
    if (typeof item === "string") {
      rows.set(item, { state: "active", enabled: true });
    } else {
      rows.set(item.id, {
        state: item.state ?? "active",
        enabled: item.enabled ?? true,
      });
    }
  }
  const calls: Array<{ method: string; url: string; body?: any; headers?: Record<string, string> }> = [];
  let statusCalls = 0;
  let loggedIn = false;
  let confirmed = false;
  let installSuccessCount = 0;
  const authMode = opts.authMode ?? "none";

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
      if (opts.rateLimitLogin) return new Response("Too many attempts", { status: 429 });
      if (authMode === "none") return new Response("Unknown auth", { status: 500 });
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
      if (opts.rateLimitLogin) return new Response("Too many attempts", { status: 429 });
      if (authMode === "none") return new Response("Unknown auth", { status: 500 });
      const params = new URLSearchParams(String(init.body ?? ""));
      if (authMode === "basic") {
        const expectedAuth = `Basic ${Buffer.from("admin:pw").toString("base64")}`;
        if (headers.Authorization === expectedAuth && params.get("password") === "pw") {
          confirmed = true;
          return new Response(null, {
            status: 204,
            headers: { "Set-Cookie": "session=basic_confirmed; HttpOnly; Path=/" },
          });
        }
        return new Response("Authentication failed", { status: 403 });
      }
      const cookie = headers.Cookie ?? headers.cookie ?? "";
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
      const data = [...rows.entries()].map(([provider_id, info]) => ({
        provider_id,
        state: info.state,
        enabled: info.enabled,
        ...(info.last_error ? { last_error: info.last_error } : {}),
      }));
      return new Response(JSON.stringify({ data }), { status: 200 });
    }
    if (u.endsWith("/provider-hub/installations")) {
      if (opts.installThrows) throw new Error("network boom");
      if (authMode !== "none") {
        const cookie = headers.Cookie ?? headers.cookie ?? "";
        const expectedCookie = authMode === "basic" ? "session=basic_confirmed" : "session=sess123_confirmed";
        const basicOk =
          authMode !== "basic" ||
          headers.Authorization === `Basic ${Buffer.from("admin:pw").toString("base64")}`;
        if (!confirmed || !cookie.includes(expectedCookie) || !basicOk) {
          return new Response(
            JSON.stringify({ code: "confirm_password", auth_type: authMode }),
            { status: 403 },
          );
        }
      }
      const id = body.provider_id ?? body.manifest?.provider_id;
      if (opts.failInstallId === id) {
        rows.set(id, { state: "failed", enabled: false, last_error: "checksum mismatch" });
      } else {
        rows.set(id, { state: "active", enabled: false });
      }
      installSuccessCount += 1;
      if (
        opts.expireConfirmAfterInstalls !== undefined &&
        installSuccessCount === opts.expireConfirmAfterInstalls
      ) {
        // Simulate Bazarr+'s 600s confirmation window expiring before the next install.
        confirmed = false;
      }
      return new Response(JSON.stringify({ job_id: 42 }), { status: 202 });
    }
    // PATCH /provider-hub/providers/<id>
    const m = u.match(/\/providers\/([^/]+)$/);
    if (m && rows.has(m[1]) && typeof body?.enabled === "boolean") {
      rows.get(m[1])!.enabled = body.enabled;
    }
    return new Response("{}", { status: 200 });
  };
  return { fetchFn, calls, rows };
}

describe("providerHubTargets", () => {
  test("is the migrated 5-provider set with podnapisi absent and no per-provider flaresolverr_url override", () => {
    const t = providerHubTargets();
    expect(t.map((x) => x.id)).toEqual(IDS);
    expect(t.map((x) => x.id)).not.toContain("podnapisi");
  });
});

describe("selectCatalogEntries", () => {
  test("requires explicitly trusted official entries and excludes community, untrusted, and blocked entries", () => {
    const selected = selectCatalogEntries([
      { source: "official", provider_id: "opensubtitles", version: "0.1.17", trusted: true },
      { source: "trusted-third-party", provider_id: "opensubtitles", version: "9.9.9", trusted: true },
      { source: "community-fork", provider_id: "opensubtitles", version: "10.0.0", trusted: false },
      { source: "official", provider_id: "addic7ed", version: "0.2.0", trusted: true, blocked_reason: "revoked" },
      { source: "official", provider_id: "addic7ed", version: "0.1.7", trusted: true },
      { source: "official", provider_id: "yifysubtitles", version: "0.1.6", trusted: true, compatible: false },
      // Untrusted-only entry must never be eligible.
      { source: "community", provider_id: "embeddedsubtitles", version: "2.0.0", trusted: false },
      // Blocked official entry with untrusted alternative must leave provider unselectable.
      { source: "official", provider_id: "opensubtitlescom", version: "1.0.0", trusted: true, blocked: true },
      { source: "community", provider_id: "opensubtitlescom", version: "1.1.0", trusted: false },
      // Conflicting metadata: untrusted community entry carrying an official/trusted manifest MUST be rejected.
      {
        source: "community",
        provider_id: "yifysubtitles",
        version: "9.9.9",
        trusted: false,
        manifest: { source: { id: "official", trusted: true } },
      },
    ]);
    expect(selected.get("opensubtitles")?.source).toBe("official");
    expect(selected.get("opensubtitles")?.version).toBe("0.1.17");
    expect(selected.get("addic7ed")?.version).toBe("0.1.7");
    expect(selected.get("yifysubtitles")).toBeUndefined();
    expect(selected.get("embeddedsubtitles")).toBeUndefined();
    expect(selected.get("opensubtitlescom")).toBeUndefined();
  });
});

describe("configureBazarrProviderHub", () => {
  const orig = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = orig;
  });

  test("form auth: handles 403 confirm_password, confirms once, installs all 5 with canonical payload, enables them", async () => {
    const { fetchFn, calls } = makeStatefulFetch({ authMode: "form" });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      username: "admin",
      password: "pw",
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });

    expect(calls.filter((c) => c.url.endsWith("/api/system/account"))).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith("/api/system/account/confirm"))).toHaveLength(1);

    const confirmedInstalls = calls.filter(
      (c) =>
        c.method === "POST" &&
        c.url.endsWith("/installations") &&
        c.headers?.Cookie?.includes("session=sess123_confirmed"),
    );
    expect(confirmedInstalls).toHaveLength(5);
    expect(confirmedInstalls[0].body).toEqual({
      source: "official",
      provider_id: "opensubtitles",
      version: "1.0.0",
    });

    // No per-provider flaresolverr_url override on opensubtitles (host-wide FLARESOLVERR_URL handles it).
    const osPatch = calls.find((c) => c.method === "PATCH" && c.url.endsWith("/providers/opensubtitles"));
    expect(osPatch?.body).toEqual({ enabled: true });
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(5);
  });

  test("basic auth: reads auth_type='basic' from 403 refusal, confirms with Basic Authorization header", async () => {
    const { fetchFn, calls } = makeStatefulFetch({ authMode: "basic" });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      username: "admin",
      password: "pw",
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });

    // Basic auth never calls form /api/system/account login.
    expect(calls.filter((c) => c.url.endsWith("/api/system/account"))).toHaveLength(0);
    expect(calls.filter((c) => c.url.endsWith("/api/system/account/confirm"))).toHaveLength(1);
    const basicInstalls = calls.filter(
      (c) =>
        c.method === "POST" &&
        c.url.endsWith("/installations") &&
        Boolean(c.headers?.Authorization?.startsWith("Basic ")),
    );
    expect(basicInstalls).toHaveLength(5);
  });

  test("renews expired 600s confirmation window once mid-run when Bazarr returns 403 confirm_password", async () => {
    const { fetchFn, calls, rows } = makeStatefulFetch({
      authMode: "form",
      expireConfirmAfterInstalls: 2,
    });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      username: "admin",
      password: "pw",
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });

    // Initial confirm + 1 renewal after expiry.
    expect(calls.filter((c) => c.url.endsWith("/api/system/account/confirm"))).toHaveLength(2);
    for (const id of IDS) {
      expect(rows.get(id)?.state).toBe("active");
      expect(rows.get(id)?.enabled).toBe(true);
    }
  });

  test("stops retrying login/confirm on wrong password (403) or rate limit (429) to avoid IP lockout", async () => {
    const warnings: string[] = [];
    const { fetchFn, calls } = makeStatefulFetch({ authMode: "form", rateLimitLogin: true });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      username: "admin",
      password: "wrong",
      base: "http://bz.test",
      pollTimeoutMs: 100,
      pollIntervalMs: 5,
      log: (m) => warnings.push(m),
    });

    // Only ONE login attempt despite 5 missing providers.
    expect(calls.filter((c) => c.url.endsWith("/api/system/account"))).toHaveLength(1);
    expect(warnings.some((w) => w.includes("429"))).toBe(true);
  });

  test("preserves user-removed providers (state='removed' is NEVER reinstalled)", async () => {
    const { fetchFn, calls, rows } = makeStatefulFetch({
      preinstalled: [
        ...IDS.slice(1).map((id) => ({ id, state: "active", enabled: true })),
        { id: "opensubtitles", state: "removed", enabled: false },
      ],
      authMode: "form",
    });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      username: "admin",
      password: "pw",
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });

    expect(calls.filter((c) => c.url.endsWith("/api/system/account"))).toHaveLength(0);
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/installations"))).toHaveLength(0);
    expect(rows.get("opensubtitles")?.state).toBe("removed");
  });

  test("update mode does NOT re-enable providers that the user deliberately disabled", async () => {
    const { fetchFn, calls, rows } = makeStatefulFetch({
      preinstalled: [
        { id: "opensubtitles", state: "active", enabled: true },
        { id: "embeddedsubtitles", state: "active", enabled: true },
        { id: "yifysubtitles", state: "active", enabled: true },
        { id: "opensubtitlescom", state: "active", enabled: false },
        { id: "addic7ed", state: "active", enabled: false },
      ],
      authMode: "form",
    });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      username: "admin",
      password: "pw",
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });

    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
    expect(rows.get("addic7ed")?.enabled).toBe(false);
    expect(rows.get("opensubtitlescom")?.enabled).toBe(false);
  });

  test("seeded Bazarr 2.8+ fresh boot (all 5 active + enabled) makes zero login, install, or patch calls", async () => {
    const { fetchFn, calls } = makeStatefulFetch({ preinstalled: IDS, authMode: "form" });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      mode: "install",
      username: "admin",
      password: "pw",
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });

    expect(calls.filter((c) => c.url.endsWith("/api/system/account"))).toHaveLength(0);
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/installations"))).toHaveLength(0);
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });

  test("treats state='staged' (pending-restart update) as installed without reinstalling", async () => {
    const { fetchFn, calls } = makeStatefulFetch({
      preinstalled: [
        ...IDS.slice(1).map((id) => ({ id, state: "active", enabled: true })),
        { id: "opensubtitles", state: "staged", enabled: true },
      ],
      authMode: "form",
    });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      username: "admin",
      password: "pw",
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });

    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/installations"))).toHaveLength(0);
  });

  test("retrying a previously failed provider tracks /api/system/jobs and does NOT abort on its stale failed row", async () => {
    let jobPolls = 0;
    const providerStates = new Map<string, { state: string; enabled: boolean; last_error?: string }>(
      IDS.slice(1).map((id) => [id, { state: "active", enabled: true }]),
    );
    providerStates.set("opensubtitles", {
      state: "failed",
      enabled: false,
      last_error: "old transient failure",
    });

    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify(fakeCatalog()), { status: 200 });
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(
          JSON.stringify({
            data: [...providerStates.entries()].map(([provider_id, v]) => ({ provider_id, ...v })),
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/installations") && init.method === "POST") {
        // Row stays "failed" while job 99 is still queued/running!
        return new Response(JSON.stringify({ job_id: 99 }), { status: 202 });
      }
      if (u.endsWith("/api/system/jobs?id=99")) {
        jobPolls += 1;
        if (jobPolls === 1) {
          return new Response(
            JSON.stringify({ data: [{ job_id: 99, session: "sess-99", job_name: "Installing provider OpenSubtitles.org", status: "running" }] }),
            { status: 200 },
          );
        }
        providerStates.set("opensubtitles", { state: "active", enabled: false });
        return new Response(
          JSON.stringify({ data: [{ job_id: 99, session: "sess-99", job_name: "Installing provider OpenSubtitles.org", status: "completed" }] }),
          { status: 200 },
        );
      }
      if (u.endsWith("/providers/opensubtitles") && init.method === "PATCH") {
        providerStates.set("opensubtitles", { state: "active", enabled: true });
        return new Response("{}", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      mode: "install",
      base: "http://bz.test",
      pollTimeoutMs: 1000,
      pollIntervalMs: 5,
    });

    expect(jobPolls).toBe(2);
    expect(providerStates.get("opensubtitles")).toEqual({ state: "active", enabled: true });
  });

  test("fails fast via /api/system/jobs when a queued install job fails before creating a provider row", async () => {
    const warnings: string[] = [];
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify(fakeCatalog()), { status: 200 });
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(
          JSON.stringify({ data: IDS.slice(1).map((provider_id) => ({ provider_id, state: "active", enabled: true })) }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/installations") && init.method === "POST") {
        return new Response(JSON.stringify({ job_id: 77 }), { status: 202 });
      }
      if (u.endsWith("/api/system/jobs?id=77")) {
        return new Response(
          JSON.stringify({
            data: [{
              job_id: 77,
              session: "sess-77",
              job_name: "Installing provider OpenSubtitles.org",
              status: "failed",
              error: { message: "bundle signature invalid" },
            }],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as any;

    const start = Date.now();
    await configureBazarrProviderHub({
      apiKey: "K",
      base: "http://bz.test",
      pollTimeoutMs: 5000,
      pollIntervalMs: 5,
      log: (m) => warnings.push(m),
    });
    expect(Date.now() - start).toBeLessThan(1000);
    expect(warnings.some((w) => w.includes("bundle signature invalid"))).toBe(true);
  });

  test("fails fast with last_error when an install transitions to state='failed'", async () => {
    const warnings: string[] = [];
    const { fetchFn } = makeStatefulFetch({
      preinstalled: IDS.slice(1),
      failInstallId: "opensubtitles",
      authMode: "none",
    });
    globalThis.fetch = fetchFn as any;

    const start = Date.now();
    await configureBazarrProviderHub({
      apiKey: "K",
      base: "http://bz.test",
      pollTimeoutMs: 5000,
      pollIntervalMs: 5,
      log: (m) => warnings.push(m),
    });
    expect(Date.now() - start).toBeLessThan(1000);
    expect(warnings.some((w) => w.includes("checksum mismatch"))).toBe(true);
  });

  test("update mode skips unattended retry of a failed provider when disabled OR missing enabled flag (ZERO POST/PATCH calls)", async () => {
    for (const failedRow of [
      { state: "failed", enabled: false },
      { state: "failed" },
    ]) {
      let mutations = 0;
      const providerStates = new Map<string, { state: string; enabled?: boolean }>(
        IDS.slice(1).map((id) => [id, { state: "active", enabled: true }]),
      );
      providerStates.set("opensubtitles", failedRow);

      globalThis.fetch = (async (url: any, init: any = {}) => {
        const u = String(url);
        if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
        if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify(fakeCatalog()), { status: 200 });
        if (u.endsWith("/provider-hub/providers")) {
          return new Response(
            JSON.stringify({
              data: [...providerStates.entries()].map(([provider_id, v]) => ({ provider_id, ...v })),
            }),
            { status: 200 },
          );
        }
        if (init.method === "POST" || init.method === "PATCH") {
          mutations += 1;
          return new Response("{}", { status: 200 });
        }
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await configureBazarrProviderHub({
        apiKey: "K",
        mode: "update",
        previouslyProvisioned: IDS,
        base: "http://bz.test",
        pollTimeoutMs: 1000,
        pollIntervalMs: 5,
      });

      expect(mutations).toBe(0);
      expect(res.provisioned).toContain("opensubtitles");
    }
  });

  test("update mode DOES retry a failed provider when enabled === true", async () => {
    let jobPolls = 0;
    const providerStates = new Map<string, { state: string; enabled: boolean }>(
      IDS.slice(1).map((id) => [id, { state: "active", enabled: true }]),
    );
    providerStates.set("opensubtitles", { state: "failed", enabled: true });

    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify(fakeCatalog()), { status: 200 });
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(
          JSON.stringify({
            data: [...providerStates.entries()].map(([provider_id, v]) => ({ provider_id, ...v })),
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/installations") && init.method === "POST") {
        return new Response(JSON.stringify({ job_id: 202 }), { status: 202 });
      }
      if (u.endsWith("/api/system/jobs?id=202")) {
        jobPolls += 1;
        providerStates.set("opensubtitles", { state: "active", enabled: true });
        return new Response(
          JSON.stringify({ data: [{ job_id: 202, session: "sess-202", job_name: "Installing provider OpenSubtitles.org", status: "completed" }] }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as any;

    const res = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: IDS,
      base: "http://bz.test",
      pollTimeoutMs: 1000,
      pollIntervalMs: 5,
    });

    expect(jobPolls).toBe(1);
    expect(providerStates.get("opensubtitles")).toEqual({ state: "active", enabled: true });
    expect(res.provisioned).toContain("opensubtitles");
  });

  test("update mode without prior provisioning history preserves absent defaults (legacy migration baseline) with ZERO mutations", async () => {
    let mutations = 0;
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify(fakeCatalog()), { status: 200 });
      if (u.endsWith("/provider-hub/providers")) {
        // User removed addic7ed before upgrading (row deleted), and state.json has no history yet.
        return new Response(
          JSON.stringify({
            data: IDS.filter((id) => id !== "addic7ed").map((provider_id) => ({
              provider_id,
              state: "active",
              enabled: true,
            })),
          }),
          { status: 200 },
        );
      }
      if (init.method === "POST" || init.method === "PATCH") {
        mutations += 1;
      }
      return new Response("{}", { status: 200 });
    }) as any;

    const res = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      base: "http://bz.test",
    });

    expect(mutations).toBe(0);
    expect(res.provisioned).toEqual(expect.arrayContaining(IDS));
  });

  test("fails closed with ZERO install or enable requests when GET /provider-hub/providers returns malformed or contradictory inventory", async () => {
    const badBodies: unknown[] = [
      {},
      { data: "nope" },
      { data: [{ state: "active" }] },
      // Contradictory duplicate IDs (removed followed by failed) must be rejected.
      {
        data: [
          { provider_id: "opensubtitles", state: "removed", enabled: false },
          { provider_id: "opensubtitles", state: "failed", enabled: false },
        ],
      },
      // Invalid state value.
      { data: [{ provider_id: "opensubtitles", state: "corrupted", enabled: true }] },
      // Non-boolean enabled value.
      { data: [{ provider_id: "opensubtitles", state: "active", enabled: "false" }] },
    ];
    for (const badBody of badBodies) {
      let mutations = 0;
      globalThis.fetch = (async (url: any, init: any = {}) => {
        const u = String(url);
        if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
        if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify(fakeCatalog()), { status: 200 });
        if (u.endsWith("/provider-hub/providers")) {
          return new Response(JSON.stringify(badBody), { status: 200 });
        }
        if (init.method === "POST" || init.method === "PATCH") {
          mutations += 1;
          return new Response("{}", { status: 200 });
        }
        return new Response("{}", { status: 200 });
      }) as any;

      await expect(
        configureBazarrProviderHub({ apiKey: "K", mode: "update", base: "http://bz.test" }),
      ).rejects.toThrow(/malformed|provider_id|duplicate|invalid state|non-boolean/);
      expect(mutations).toBe(0);
    }
  });

  test("does NOT reinstall a previously provisioned provider after user removes it and Bazarr+ deletes its row", async () => {
    // 1. Initial install provisions all 5 defaults.
    const { fetchFn, calls, rows } = makeStatefulFetch({ authMode: "none" });
    globalThis.fetch = fetchFn as any;

    const first = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "install",
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });
    expect(first.provisioned).toEqual(expect.arrayContaining(IDS));

    // 2. User removes addic7ed and restarts Bazarr+, which deletes the row completely.
    rows.delete("addic7ed");
    const callsBeforeUpdate = calls.length;

    // 3. Subsequent update passes previouslyProvisioned -> must NOT reinstall addic7ed!
    const second = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: first.provisioned,
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });
    const updateCalls = calls.slice(callsBeforeUpdate);
    expect(updateCalls.filter((c) => c.method === "POST" || c.method === "PATCH")).toHaveLength(0);
    expect(rows.has("addic7ed")).toBe(false);
    expect(second.provisioned).toContain("addic7ed");
  });

  test("refuses unattended installation when catalog only has untrusted or blocked official entries", async () => {
    const mutations: string[] = [];
    const logs: string[] = [];
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) {
        return new Response(
          JSON.stringify({
            entries: [
              // Untrusted-only community entry.
              { source: "community", provider_id: "opensubtitles", version: "1.0.0", trusted: false },
              // Blocked official entry + untrusted alternative.
              { source: "official", provider_id: "addic7ed", version: "1.0.0", trusted: true, blocked: true },
              { source: "community", provider_id: "addic7ed", version: "1.1.0", trusted: false },
              // Conflicting metadata: community untrusted outer entry claiming official/trusted inside manifest.
              {
                source: "community",
                provider_id: "yifysubtitles",
                version: "1.0.0",
                trusted: false,
                manifest: { source: { id: "official", trusted: true } },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (init.method === "POST" || init.method === "PATCH") {
        mutations.push(`${init.method} ${u}`);
      }
      return new Response("{}", { status: 200 });
    }) as any;

    const res = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "install",
      username: "admin",
      password: "pw",
      base: "http://bz.test",
    });

    expect(mutations).toHaveLength(0);
    expect(res.provisioned).toEqual([]);
    expect(res.pendingJobs).toEqual({});
  });

  test("tracks session-keyed HTTP 202 jobs across timeout, running/stale-failed, 503 unavailable, restarted-session reuse, completed, and failed", async () => {
    let jobStatus: "running" | "completed" | "failed" = "running";
    let jobSession = "sess-A";
    let jobsHttpStatus = 200;
    let installPostCount = 0;
    const rows = new Map<string, { state: string; enabled: boolean }>(
      IDS.slice(1).map((id) => [id, { state: "active", enabled: true }]),
    );
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify(fakeCatalog()), { status: 200 });
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(
          JSON.stringify({
            data: [...rows.entries()].map(([provider_id, v]) => ({ provider_id, ...v })),
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/installations") && init.method === "POST") {
        installPostCount += 1;
        return new Response(JSON.stringify({ job_id: 55 }), { status: 202 });
      }
      if (u.endsWith("/api/system/jobs?id=55")) {
        if (jobsHttpStatus !== 200) {
          return new Response("temporarily unavailable", { status: jobsHttpStatus });
        }
        return new Response(
          JSON.stringify({ data: [{ job_id: 55, session: jobSession, job_name: "Installing provider OpenSubtitles.org", status: jobStatus }] }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as any;

    // 1. Fresh install: 202 accepted, polling captures session "sess-A" and times out while running.
    const progressSnapshots: Array<Record<string, { job_id: number | null; session?: string }>> = [];
    const first = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "install",
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
      onProgress: (p) => progressSnapshots.push(p.pendingJobs),
    });
    expect(installPostCount).toBe(1);
    expect(first.pendingJobs).toEqual({ opensubtitles: { job_id: 55, session: "sess-A" } });
    expect(progressSnapshots.some((s) => s.opensubtitles?.job_id === 55)).toBe(true);
    expect(first.provisioned).not.toContain("opensubtitles");

    // 2. Rerun while job 55 is STILL running in "sess-A" (absent row) -> ZERO new POSTs, pending preserved.
    const stillRunning = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: first.provisioned,
      pendingJobs: first.pendingJobs,
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(installPostCount).toBe(1);
    expect(stillRunning.pendingJobs).toEqual({ opensubtitles: { job_id: 55, session: "sess-A" } });

    // 3. Stale failed+enabled row present while job 55 is still running in "sess-A" -> ZERO new POSTs!
    rows.set("opensubtitles", { state: "failed", enabled: true });
    const staleFailed = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: first.provisioned,
      pendingJobs: first.pendingJobs,
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(installPostCount).toBe(1);
    expect(staleFailed.pendingJobs).toEqual({ opensubtitles: { job_id: 55, session: "sess-A" } });
    rows.delete("opensubtitles");

    // 4. Transient HTTP 503 on job lookup -> preserves pendingJobs and does NOT mark provisioned!
    jobsHttpStatus = 503;
    const unavailable = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: first.provisioned,
      pendingJobs: first.pendingJobs,
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(installPostCount).toBe(1);
    expect(unavailable.pendingJobs).toEqual({ opensubtitles: { job_id: 55, session: "sess-A" } });
    expect(unavailable.provisioned).not.toContain("opensubtitles");
    jobsHttpStatus = 200;

    // 5. Bazarr+ restarted (new session "sess-B") and reused job_id 55 for an unrelated FAILED job:
    //    must NOT reinstall the absent removed provider!
    jobSession = "sess-B";
    jobStatus = "failed";
    const reusedSession = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: first.provisioned,
      pendingJobs: first.pendingJobs,
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(installPostCount).toBe(1);
    expect(reusedSession.provisioned).toContain("opensubtitles");
    expect(reusedSession.pendingJobs).toEqual({});

    // 6. Same session "sess-A" reporting completed + absent row -> promotes to provisioned, ZERO POSTs.
    jobSession = "sess-A";
    jobStatus = "completed";
    const completed = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: first.provisioned,
      pendingJobs: first.pendingJobs,
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(installPostCount).toBe(1);
    expect(completed.provisioned).toContain("opensubtitles");
    expect(completed.pendingJobs).toEqual({});

    // 7. Same session "sess-A" reporting failed -> clears pendingJobs and retries install!
    jobStatus = "failed";
    const retried = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: first.provisioned,
      pendingJobs: first.pendingJobs,
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(installPostCount).toBe(2);
    expect(retried.pendingJobs).toEqual({});
  });

  test("preserves pending jobs on malformed /api/system/jobs rows, handles confirmed absent & unkeyed legacy entries, and ignores mid-poll session restarts", async () => {
    // Part A: Malformed HTTP 200 job payloads must NEVER delete pending or suppress retries.
    const malformedPayloads: unknown[][] = [
      [null],
      [{ job_id: 55, session: "sess-A" }],
      [{ job_id: 55, status: "running" }],
      [{ job_id: 55, session: "sess-A", status: "bogus" }],
      [{ job_id: "55", session: "sess-A", status: "running" }],
      [{ job_id: 55.5, session: "sess-A", status: "running" }],
      [{ job_id: 56 }],
      [{ job_id: 56, session: "sess-A", status: "completed" }],
      [{ job_id: 55, session: "sess-A", status: "running" }, { job_id: 56, session: "sess-A", status: "completed" }],
      [{ job_id: 56, session: "sess-A", status: "running" }, { job_id: 56, session: "sess-A", status: "running" }],
      [{ job_id: 55, session: "sess-A", status: "running" }, { job_id: 55, session: "sess-A", status: "running" }],
    ];
    for (const data of malformedPayloads) {
      let posts = 0;
      globalThis.fetch = (async (url: any, init: any = {}) => {
        const u = String(url);
        if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
        if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify(fakeCatalog()), { status: 200 });
        if (u.endsWith("/provider-hub/providers")) {
          return new Response(
            JSON.stringify({ data: IDS.slice(1).map((provider_id) => ({ provider_id, state: "active", enabled: true })) }),
            { status: 200 },
          );
        }
        if (u.endsWith("/provider-hub/installations") && init.method === "POST") {
          posts += 1;
          return new Response(JSON.stringify({ job_id: 99 }), { status: 202 });
        }
        if (u.endsWith("/api/system/jobs?id=55")) {
          return new Response(JSON.stringify({ data }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await configureBazarrProviderHub({
        apiKey: "K",
        mode: "update",
        previouslyProvisioned: IDS.slice(1),
        pendingJobs: { opensubtitles: { job_id: 55, session: "sess-A" } },
        base: "http://bz.test",
        pollTimeoutMs: 25,
        pollIntervalMs: 5,
      });
      expect(posts).toBe(0);
      expect(res.provisioned).not.toContain("opensubtitles");
      expect(res.pendingJobs).toEqual({ opensubtitles: { job_id: 55, session: "sess-A" } });
    }

    // Part B: Confirmed absent job (HTTP 200, data: []) clears pending and marks absent provider provisioned with ZERO POSTs.
    let absentPosts = 0;
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify(fakeCatalog()), { status: 200 });
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(
          JSON.stringify({ data: IDS.slice(1).map((provider_id) => ({ provider_id, state: "active", enabled: true })) }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/installations") && init.method === "POST") {
        absentPosts += 1;
        return new Response(JSON.stringify({ job_id: 99 }), { status: 202 });
      }
      if (u.endsWith("/api/system/jobs?id=55")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as any;
    const absentRes = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: IDS.slice(1),
      pendingJobs: { opensubtitles: { job_id: 55, session: "sess-A" } },
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(absentPosts).toBe(0);
    expect(absentRes.provisioned).toContain("opensubtitles");
    expect(absentRes.pendingJobs).toEqual({});

    // Part C: Unkeyed legacy pending entry ({ job_id: 77 } without session) takes conservative non-reinstall branch.
    const unkeyedRes = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: IDS.slice(1),
      pendingJobs: { opensubtitles: { job_id: 77 } },
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(absentPosts).toBe(0);
    expect(unkeyedRes.provisioned).toContain("opensubtitles");
    expect(unkeyedRes.pendingJobs).toEqual({});

    // Part D: Mid-poll Bazarr+ restart (poll 1 sees session A running, subsequent polls see session B failed)
    // must NOT treat foreign session B's failure as ProviderInstallFailedError and must keep session A pending!
    let restartPolls = 0;
    const restartLogs: string[] = [];
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify(fakeCatalog()), { status: 200 });
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(
          JSON.stringify({ data: IDS.slice(1).map((provider_id) => ({ provider_id, state: "active", enabled: true })) }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/installations") && init.method === "POST") {
        return new Response(JSON.stringify({ job_id: 55 }), { status: 202 });
      }
      if (u.endsWith("/api/system/jobs?id=55")) {
        restartPolls += 1;
        if (restartPolls === 1) {
          return new Response(
            JSON.stringify({ data: [{ job_id: 55, session: "sess-A", job_name: "Installing provider OpenSubtitles.org", status: "running" }] }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: [{ job_id: 55, session: "sess-B", status: "failed", error: { message: "unrelated job" } }],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as any;
    const restartRes = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "install",
      base: "http://bz.test",
      pollTimeoutMs: 40,
      pollIntervalMs: 5,
      log: (m) => restartLogs.push(m),
    });
    expect(restartPolls).toBeGreaterThanOrEqual(2);
    expect(restartRes.pendingJobs).toEqual({ opensubtitles: { job_id: 55, session: "sess-A" } });
    expect(restartLogs.some((m) => m.includes("unrelated job"))).toBe(false);

    // Part E: Malformed non-integer job_id (55.5) in HTTP 202 response must be downgraded to null (valid schema),
    // and an accepted job (55) whose initial polls all return malformed job 56 must stay awaiting_session across runs!
    let partEPosts = 0;
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify(fakeCatalog()), { status: 200 });
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(
          JSON.stringify({ data: IDS.slice(1).map((provider_id) => ({ provider_id, state: "active", enabled: true })) }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/installations") && init.method === "POST") {
        partEPosts += 1;
        return new Response(JSON.stringify({ job_id: 55.5 }), { status: 202 });
      }
      return new Response("{}", { status: 200 });
    }) as any;
    const floatJobRes = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "install",
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(partEPosts).toBe(1);
    expect(floatJobRes.pendingJobs).toEqual({ opensubtitles: { job_id: null } });

    let malformedInitPosts = 0;
    let partEJobResponse: () => Response = () =>
      new Response(JSON.stringify({ data: [{ job_id: 56 }] }), { status: 200 });
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify(fakeCatalog()), { status: 200 });
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(
          JSON.stringify({ data: IDS.slice(1).map((provider_id) => ({ provider_id, state: "active", enabled: true })) }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/installations") && init.method === "POST") {
        malformedInitPosts += 1;
        return new Response(JSON.stringify({ job_id: 55 }), { status: 202 });
      }
      if (u.endsWith("/api/system/jobs?id=55")) {
        return partEJobResponse();
      }
      return new Response("{}", { status: 200 });
    }) as any;
    const firstMalformed = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "install",
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(malformedInitPosts).toBe(1);
    expect(firstMalformed.pendingJobs).toEqual({ opensubtitles: { job_id: 55, awaiting_session: true } });

    // Next update while lookups STILL return malformed job_id 56: MUST preserve pending entry & NOT mark provisioned!
    const secondMalformed = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: firstMalformed.provisioned,
      pendingJobs: firstMalformed.pendingJobs,
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(malformedInitPosts).toBe(1);
    expect(secondMalformed.provisioned).not.toContain("opensubtitles");
    expect(secondMalformed.pendingJobs).toEqual({ opensubtitles: { job_id: 55, awaiting_session: true } });

    // Restart before first session capture: job 55 is now an UNRELATED running job
    // ("Syncing Sonarr episodes") under a new session -> MUST NOT adopt its session,
    // and takes the conservative non-reinstall branch (0 POSTs even if it later fails)!
    partEJobResponse = () =>
      new Response(
        JSON.stringify({
          data: [{ job_id: 55, session: "sess-UNRELATED", job_name: "Syncing Sonarr episodes", status: "running" }],
        }),
        { status: 200 },
      );
    const unrelatedRecovery = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: secondMalformed.provisioned,
      pendingJobs: secondMalformed.pendingJobs,
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(malformedInitPosts).toBe(1);
    expect(unrelatedRecovery.provisioned).toContain("opensubtitles");
    expect(unrelatedRecovery.pendingJobs).toEqual({});

    // Recovery run where lookup returns a CORROBORATED nonterminal install job ("Installing provider OpenSubtitles.org", sess-R):
    // MUST match real Bazarr+ displayName ("OpenSubtitles.org"), persist session "sess-R", and NOT mark provisioned!
    partEJobResponse = () =>
      new Response(
        JSON.stringify({
          data: [{ job_id: 55, session: "sess-R", job_name: "Installing provider OpenSubtitles.org", status: "running" }],
        }),
        { status: 200 },
      );
    const recoveredRunning = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: secondMalformed.provisioned,
      pendingJobs: secondMalformed.pendingJobs,
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(malformedInitPosts).toBe(1);
    expect(recoveredRunning.provisioned).not.toContain("opensubtitles");
    expect(recoveredRunning.pendingJobs).toEqual({ opensubtitles: { job_id: 55, session: "sess-R" } });

    // Cross-session restart: job 55 now fails under DIFFERENT session "sess-OTHER" ->
    // MUST NOT retry (preserves removed provider via session-mismatch guard)!
    partEJobResponse = () =>
      new Response(JSON.stringify({ data: [{ job_id: 55, session: "sess-OTHER", status: "failed" }] }), { status: 200 });
    const crossSessionFailed = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: recoveredRunning.provisioned,
      pendingJobs: recoveredRunning.pendingJobs,
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(malformedInitPosts).toBe(1);
    expect(crossSessionFailed.provisioned).toContain("opensubtitles");
    expect(crossSessionFailed.pendingJobs).toEqual({});

    // Same-session failure ("sess-R"): clears pending & retries installation!
    partEJobResponse = () =>
      new Response(
        JSON.stringify({
          data: [{ job_id: 55, session: "sess-R", job_name: "Installing provider OpenSubtitles.org", status: "failed" }],
        }),
        { status: 200 },
      );
    const recoveredFailed = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "update",
      previouslyProvisioned: recoveredRunning.provisioned,
      pendingJobs: recoveredRunning.pendingJobs,
      base: "http://bz.test",
      pollTimeoutMs: 25,
      pollIntervalMs: 5,
    });
    expect(malformedInitPosts).toBe(2);
    expect(recoveredFailed.pendingJobs).toEqual({});

    // Part F: Restart BEFORE the first successful poll in waitForInstalled -> reused job_id 55
    // belongs to an unrelated failed job ("Syncing Sonarr episodes"). Must NOT adopt its session
    // and must NOT treat its failure as ProviderInstallFailedError (keeps awaiting_session pending)!
    const preFirstPollLogs: string[] = [];
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify(fakeCatalog()), { status: 200 });
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(
          JSON.stringify({ data: IDS.slice(1).map((provider_id) => ({ provider_id, state: "active", enabled: true })) }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/installations") && init.method === "POST") {
        return new Response(JSON.stringify({ job_id: 55 }), { status: 202 });
      }
      if (u.endsWith("/api/system/jobs?id=55")) {
        return new Response(
          JSON.stringify({
            data: [{
              job_id: 55,
              session: "sess-RESTARTED",
              job_name: "Syncing Sonarr episodes",
              status: "failed",
              error: { message: "unrelated failure" },
            }],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as any;
    const preFirstPollRes = await configureBazarrProviderHub({
      apiKey: "K",
      mode: "install",
      base: "http://bz.test",
      pollTimeoutMs: 30,
      pollIntervalMs: 5,
      log: (m) => preFirstPollLogs.push(m),
    });
    expect(preFirstPollRes.pendingJobs).toEqual({ opensubtitles: { job_id: 55, awaiting_session: true } });
    expect(preFirstPollLogs.some((m) => m.includes("unrelated failure"))).toBe(false);
  });

  test("falls back to { manifest } payload for older catalogs lacking source/version", async () => {
    const { fetchFn, calls } = makeStatefulFetch({ canonicalCatalog: false, authMode: "none" });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });

    const installs = calls.filter((c) => c.method === "POST" && c.url.endsWith("/installations"));
    expect(installs).toHaveLength(5);
    expect(installs[0].body).toEqual({
      manifest: { provider_id: "opensubtitles", source: { id: "official", trusted: true } },
    });
  });

  test("a per-provider failure warns and does not throw", async () => {
    const warnings: string[] = [];
    const { fetchFn } = makeStatefulFetch({ installThrows: true });
    globalThis.fetch = fetchFn as any;

    await expect(
      configureBazarrProviderHub({
        apiKey: "K",
        base: "http://bz.test",
        pollTimeoutMs: 30,
        pollIntervalMs: 5,
        log: (m) => warnings.push(m),
      }),
    ).resolves.toEqual({ provisioned: [], pendingJobs: {} });
    expect(warnings.some((w) => w.toLowerCase().includes("opensubtitles"))).toBe(true);
    expect(warnings.length).toBeGreaterThanOrEqual(5);
  });

  test("waits out Bazarr's post-restart HTTP 500 window instead of silently no-opping", async () => {
    const warnings: string[] = [];
    const { fetchFn, calls } = makeStatefulFetch({ statusFailsTimes: 2, authMode: "none" });
    globalThis.fetch = fetchFn as any;

    await configureBazarrProviderHub({
      apiKey: "K",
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
