import { describe, expect, test, afterEach } from "bun:test";
import {
  renderSportarrConfig,
  readExistingSportarrApiKey,
} from "../../src/renderer/sportarr-config.js";
import {
  seedSportarrAdmin,
  configureSportarr,
  type SportarrAuthOptions,
} from "../../src/wiring/sportarr.js";

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
});

describe("sportarr config.xml renderer", () => {
  test("renders minimal valid XML with ApiKey, Port 1867, and None auth for first boot", () => {
    const xml = renderSportarrConfig({ apiKey: "abc123def456" });
    expect(xml).toContain("<Config>");
    expect(xml).toContain("<ApiKey>abc123def456</ApiKey>");
    expect(xml).toContain("<Port>1867</Port>");
    expect(xml).toContain("<AuthenticationMethod>None</AuthenticationMethod>");
    expect(readExistingSportarrApiKey(xml)).toBe("abc123def456");
  });

  test("escapes XML special characters in ApiKey", () => {
    const xml = renderSportarrConfig({ apiKey: "a&b<c>" });
    expect(xml).toContain("<ApiKey>a&amp;b&lt;c&gt;</ApiKey>");
  });

  test("readExistingSportarrApiKey returns undefined when absent or blank", () => {
    expect(readExistingSportarrApiKey("<Config></Config>")).toBeUndefined();
    expect(readExistingSportarrApiKey("<Config><ApiKey>   </ApiKey></Config>")).toBeUndefined();
  });
});

describe("seedSportarrAdmin", () => {
  const BASE_OPTS: SportarrAuthOptions = {
    apiKey: "sportarr-key",
    username: "admin",
    password: "s3cret-password",
    baseUrl: "http://sportarr.test",
  };

  test("enables forms auth and writes admin credentials on an unseeded instance", async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ url: String(url), method, body });
      if (method === "GET") {
        return new Response(
          JSON.stringify({
            id: 1,
            hostSettings: JSON.stringify({ port: 1867 }),
            securitySettings: JSON.stringify({
              authenticationMethod: "none",
              authenticationRequired: "disabledforlocaladdresses",
              username: "",
              password: "",
              apiKey: "sportarr-key",
            }),
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify(body), { status: 200 });
    }) as any;

    await expect(seedSportarrAdmin(BASE_OPTS)).resolves.toBe("seeded");
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("http://sportarr.test/api/settings");
    expect(calls[1].method).toBe("PUT");
    const putSecurity = JSON.parse(calls[1].body.securitySettings);
    expect(putSecurity.authenticationMethod).toBe("forms");
    expect(putSecurity.authenticationRequired).toBe("enabled");
    expect(putSecurity.username).toBe("admin");
    expect(putSecurity.password).toBe("s3cret-password");
    // Preserves sibling settings blocks intact
    expect(calls[1].body.hostSettings).toBe(JSON.stringify({ port: 1867 }));
  });

  test("does not overwrite existing user credentials when auth is already enabled", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (_url: any, init: any) => {
      calls.push(init?.method ?? "GET");
      return new Response(
        JSON.stringify({
          securitySettings: JSON.stringify({
            authenticationMethod: "forms",
            authenticationRequired: "enabled",
            username: "existing-user",
            password: "",
          }),
        }),
        { status: 200 },
      );
    }) as any;

    await expect(seedSportarrAdmin(BASE_OPTS)).resolves.toBe("exists");
    expect(calls).toEqual(["GET"]);
  });

  test("rejects when PUT /api/settings returns an error status", async () => {
    globalThis.fetch = (async (_url: any, init: any) => {
      if ((init?.method ?? "GET") === "GET") {
        return new Response(
          JSON.stringify({
            securitySettings: JSON.stringify({ authenticationMethod: "none", username: "" }),
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: "Password too short" }), { status: 400 });
    }) as any;

    await expect(seedSportarrAdmin(BASE_OPTS)).rejects.toThrow(/PUT .* failed: HTTP 400/);
  });
});

describe("configureSportarr", () => {
  test("creates missing root folders and qBittorrent download client (type 0)", async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ url: u, method, body });
      if (u.endsWith("/api/rootfolder") && method === "GET") {
        return new Response(JSON.stringify([{ id: 1, path: "/data/media/sports" }]), { status: 200 });
      }
      if (u.endsWith("/api/rootfolder") && method === "POST") {
        return new Response(JSON.stringify({ id: 2, path: body.path }), { status: 201 });
      }
      if (u.endsWith("/api/downloadclient") && method === "GET") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (u.endsWith("/api/downloadclient") && method === "POST") {
        return new Response(JSON.stringify({ id: 1, ...body }), { status: 201 });
      }
      return new Response("not found", { status: 404 });
    }) as any;

    await configureSportarr("sportarr-key", {
      rootFolder: "/data/media/sports",
      extraFolders: ["/data/extra-0/sports"],
      qbitUser: "admin",
      qbitPass: "pw",
      category: "sportarr",
      baseUrl: "http://sportarr.test",
    });

    const folderPosts = calls.filter((c) => c.url.endsWith("/api/rootfolder") && c.method === "POST");
    expect(folderPosts).toHaveLength(1);
    expect(folderPosts[0].body).toEqual({ path: "/data/extra-0/sports" });

    const dcPosts = calls.filter((c) => c.url.endsWith("/api/downloadclient") && c.method === "POST");
    expect(dcPosts).toHaveLength(1);
    expect(dcPosts[0].body.type).toBe(0);
    expect(dcPosts[0].body.host).toBe("qbittorrent");
    expect(dcPosts[0].body.port).toBe(8080);
    expect(dcPosts[0].body.category).toBe("sportarr");
  });

  test("updates existing qBittorrent client host in place when VPN toggles to gluetun", async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ url: u, method, body });
      if (u.endsWith("/api/rootfolder")) {
        return new Response(JSON.stringify([{ id: 1, path: "/data/media/sports" }]), { status: 200 });
      }
      if (u.endsWith("/api/downloadclient") && method === "GET") {
        return new Response(
          JSON.stringify([{ id: 7, name: "qBittorrent", type: 0, host: "qbittorrent", port: 8080, category: "sportarr" }]),
          { status: 200 },
        );
      }
      if (u.endsWith("/api/downloadclient/7") && method === "PUT") {
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as any;

    await configureSportarr("sportarr-key", {
      rootFolder: "/data/media/sports",
      extraFolders: [],
      qbitUser: "admin",
      qbitPass: "pw",
      qbitHost: "gluetun",
      baseUrl: "http://sportarr.test",
    });

    const putCall = calls.find((c) => c.method === "PUT");
    expect(putCall).toBeDefined();
    expect(putCall!.url).toBe("http://sportarr.test/api/downloadclient/7");
    expect(putCall!.body.host).toBe("gluetun");
    expect(putCall!.body.username).toBe("admin");
    expect(putCall!.body.password).toBe("pw");
  });
});
