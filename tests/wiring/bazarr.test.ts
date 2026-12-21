import { describe, expect, test, afterEach } from "bun:test";
import {
  BazarrSettingsReadValidationError,
  configureBazarrLanguages,
  configureBazarrSportarr,
  confirmLegacyTranslatorStopped,
  waitForBazarrApiReady,
} from "../../src/wiring/bazarr.js";

describe("configureBazarrLanguages", () => {
  const orig = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = orig;
  });

  test("preserves existing custom profiles, profile 1 customizations, and enabled languages on reconfigure", async () => {
    let postedForm: URLSearchParams | null = null;
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) {
        return new Response("{}", { status: 200 });
      }
      if (u.endsWith("/api/system/languages/profiles")) {
        return new Response(
          JSON.stringify([
            {
              profileId: 1,
              name: "My Custom Default",
              cutoff: 1,
              items: [
                {
                  id: 1,
                  language: "en",
                  audio_exclude: "True",
                  audio_only_include: "False",
                  hi: "False",
                  forced: "False",
                },
              ],
              mustContain: ["web"],
              mustNotContain: ["cam"],
              originalFormat: 1,
              tag: "custom",
              combine: null,
              plugin_options: { ai_repair: { enabled: true } },
            },
            {
              profileId: 2,
              name: "Anime",
              cutoff: null,
              items: [
                {
                  id: 1,
                  language: "ja",
                  audio_exclude: "False",
                  audio_only_include: "False",
                  hi: "False",
                  forced: "False",
                },
              ],
              mustContain: [],
              mustNotContain: [],
              originalFormat: null,
              tag: null,
              combine: null,
            },
          ]),
          { status: 200 },
        );
      }
      if (u.includes("/api/system/languages")) {
        return new Response(
          JSON.stringify([
            { code2: "en", enabled: true },
            { code2: "ja", enabled: true },
            { code2: "fr", enabled: false },
          ]),
          { status: 200 },
        );
      }
      if (u.endsWith("/api/system/settings") && init.method === "POST") {
        postedForm = new URLSearchParams(String(init.body));
        return new Response("", { status: 204 });
      }
      return new Response("not found", { status: 404 });
    }) as any;

    await configureBazarrLanguages({
      apiKey: "K",
      languages: ["en", "hu"],
      base: "http://bz.test",
    });

    expect(postedForm).not.toBeNull();
    // Keeps existing "ja" enabled alongside requested "en" and "hu".
    expect(postedForm!.getAll("languages-enabled")).toEqual(["en", "ja", "hu"]);

    const profiles = JSON.parse(postedForm!.get("languages-profiles")!);
    expect(profiles).toHaveLength(2);
    // Profile 1 preserves custom name, cutoff, filters, plugin_options, existing item flags, and appends "hu".
    const p1 = profiles.find((p: any) => p.profileId === 1);
    expect(p1.name).toBe("My Custom Default");
    expect(p1.cutoff).toBe(1);
    expect(p1.mustContain).toBe('["web"]');
    expect(p1.mustNotContain).toBe('["cam"]');
    expect(p1.plugin_options).toEqual({ ai_repair: { enabled: true } });
    expect(p1.items).toHaveLength(2);
    expect(p1.items[0].audio_exclude).toBe("True");
    expect(p1.items[1]).toMatchObject({ id: 2, language: "hu", audio_only_include: "False" });
    // User-created Profile 2 ("Anime") is preserved, never deleted.
    const p2 = profiles.find((p: any) => p.profileId === 2);
    expect(p2.name).toBe("Anime");
    expect(p2.items[0].language).toBe("ja");
  });

  test("fails closed and sends ZERO settings POSTs when GET /languages/profiles fails", async () => {
    let settingsPostCount = 0;
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) {
        return new Response("db locked", { status: 500 });
      }
      if (u.includes("/api/system/languages")) {
        return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      }
      if (u.endsWith("/api/system/settings") && init.method === "POST") {
        settingsPostCount += 1;
        return new Response("", { status: 204 });
      }
      return new Response("not found", { status: 404 });
    }) as any;

    await expect(
      configureBazarrLanguages({ apiKey: "K", languages: ["en"], base: "http://bz.test" }),
    ).rejects.toThrow(/500|Failed to read existing Bazarr language profiles/);
    expect(settingsPostCount).toBe(0);
  });

  test("fails closed and sends ZERO settings POSTs when GET /languages returns unexpected shape", async () => {
    let settingsPostCount = 0;
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (u.includes("/api/system/languages")) {
        return new Response(JSON.stringify({ unexpected: true }), { status: 200 });
      }
      if (u.endsWith("/api/system/settings") && init.method === "POST") {
        settingsPostCount += 1;
        return new Response("", { status: 204 });
      }
      return new Response("not found", { status: 404 });
    }) as any;

    await expect(
      configureBazarrLanguages({ apiKey: "K", languages: ["en"], base: "http://bz.test" }),
    ).rejects.toThrow(/expected array/);
    expect(settingsPostCount).toBe(0);
  });

  test("fails closed with ZERO settings POSTs on malformed or truncated profiles (items: null, missing filter/cutoff fields, duplicate profileId, or non-200)", async () => {
    const validBase = {
      profileId: 1,
      name: "Custom",
      cutoff: null,
      items: [],
      mustContain: [],
      mustNotContain: [],
      originalFormat: null,
      tag: null,
      combine: null,
    };
    const { combine: _omittedCombine, ...missingCombine } = validBase;
    const badResponses: Array<{ status: number; body: unknown; pattern: RegExp }> = [
      {
        status: 200,
        body: [{ ...validBase, items: null }],
        pattern: /Malformed profile items/,
      },
      {
        status: 200,
        body: [{ ...validBase, items: [{ id: 1 }] }],
        pattern: /Malformed profile item fields/,
      },
      {
        status: 200,
        body: [
          { ...validBase, profileId: 1, name: "A" },
          { ...validBase, profileId: 1, name: "B" },
        ],
        pattern: /Duplicate profileId/,
      },
      {
        // Truncated profile missing mustContain/mustNotContain/cutoff/originalFormat/tag/combine.
        status: 200,
        body: [{ profileId: 1, name: "Truncated", items: [] }],
        pattern: /Malformed profile cutoff/,
      },
      {
        status: 200,
        body: [missingCombine],
        pattern: /Malformed profile combine/,
      },
      {
        status: 200,
        body: [{ ...validBase, combine: "invalid" }],
        pattern: /Malformed profile combine/,
      },
      {
        status: 200,
        body: [{ ...validBase, mustContain: "not-an-array" }],
        pattern: /Malformed profile mustContain/,
      },
      {
        status: 200,
        body: [{ ...validBase, mustNotContain: [123] }],
        pattern: /Malformed profile mustNotContain/,
      },
      {
        status: 200,
        body: [{ ...validBase, originalFormat: "bad" }],
        pattern: /Malformed profile originalFormat/,
      },
      {
        status: 200,
        body: [{ ...validBase, tag: 42 }],
        pattern: /Malformed profile tag/,
      },
      {
        status: 204,
        body: [],
        pattern: /HTTP 204/,
      },
    ];

    for (const tc of badResponses) {
      let settingsPostCount = 0;
      globalThis.fetch = (async (url: any, init: any = {}) => {
        const u = String(url);
        if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
        if (u.endsWith("/api/system/languages/profiles")) {
          return tc.status === 204
            ? new Response(null, { status: 204 })
            : new Response(JSON.stringify(tc.body), { status: tc.status });
        }
        if (u.includes("/api/system/languages")) {
          return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
        }
        if (u.endsWith("/api/system/settings") && init.method === "POST") {
          settingsPostCount += 1;
          return new Response("", { status: 204 });
        }
        return new Response("not found", { status: 404 });
      }) as any;

      await expect(
        configureBazarrLanguages({ apiKey: "K", languages: ["en"], base: "http://bz.test" }),
      ).rejects.toThrow(tc.pattern);
      expect(settingsPostCount).toBe(0);
    }
  });

  test("fails closed with ZERO settings POSTs on empty or malformed language entries (empty [], missing boolean enabled, or empty code2)", async () => {
    const badPayloads: unknown[] = [
      [],
      [{ code2: "ja" }],
      [{ code2: "ja", enabled: "yes" }],
      [{ code2: "", enabled: true }],
    ];

    for (const payload of badPayloads) {
      let settingsPostCount = 0;
      globalThis.fetch = (async (url: any, init: any = {}) => {
        const u = String(url);
        if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
        if (u.endsWith("/api/system/languages/profiles")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (u.includes("/api/system/languages")) {
          return new Response(JSON.stringify(payload), { status: 200 });
        }
        if (u.endsWith("/api/system/settings") && init.method === "POST") {
          settingsPostCount += 1;
          return new Response("", { status: 204 });
        }
        return new Response("not found", { status: 404 });
      }) as any;

      let caught: unknown;
      try {
        await configureBazarrLanguages({ apiKey: "K", languages: ["en"], base: "http://bz.test" });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BazarrSettingsReadValidationError);
      expect(settingsPostCount).toBe(0);
    }
  });

  test("converts invalid HTTP 200 JSON into BazarrSettingsReadValidationError and prioritizes HTTP 401 over schema errors", async () => {
    let settingsPostCount = 0;
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) {
        return new Response("<html>not json</html>", { status: 200 });
      }
      if (u.includes("/api/system/languages")) {
        return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      }
      if (u.endsWith("/api/system/settings") && init.method === "POST") {
        settingsPostCount += 1;
      }
      return new Response("", { status: 204 });
    }) as any;

    let caught: unknown;
    try {
      await configureBazarrLanguages({ apiKey: "K", languages: ["en"], base: "http://bz.test" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BazarrSettingsReadValidationError);
    expect(settingsPostCount).toBe(0);

    // When profiles rejects with schema error FIRST while languages returns 401 slightly later,
    // the fatal 401 error MUST win over BazarrSettingsReadValidationError.
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) {
        return new Response(JSON.stringify({ wrong: true }), { status: 200 });
      }
      if (u.includes("/api/system/languages")) {
        await new Promise((r) => setTimeout(r, 15));
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response("", { status: 204 });
    }) as any;

    let fatalCaught: unknown;
    try {
      await configureBazarrLanguages({ apiKey: "K", languages: ["en"], base: "http://bz.test" });
    } catch (err) {
      fatalCaught = err;
    }
    expect(fatalCaught).not.toBeInstanceOf(BazarrSettingsReadValidationError);
    expect(String((fatalCaught as Error)?.message)).toContain("401");
  }, 15_000);

  test("waitForBazarrApiReady fails fast after 3 consecutive HTTP 401 rejections instead of burning full timeout", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("Unauthorized", { status: 401 });
    }) as any;

    const start = Date.now();
    await expect(
      waitForBazarrApiReady("http://bz.test", "WRONG", 30_000, 10),
    ).rejects.toThrow(/3 consecutive HTTP 401/);
    expect(calls).toBe(3);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe("confirmLegacyTranslatorStopped", () => {
  const orig = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = orig;
  });

  const TOKEN = "0123456789abcdef0123456789abcdef";

  test("returns 'none' when no legacy translator announcement is present (including remote rows with empty string text)", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ text: "Other notice" }, { text: "" }] }), { status: 200 })) as any;
    const result = await confirmLegacyTranslatorStopped({ apiKey: "K", base: "http://bz.test" });
    expect(result).toBe("none");
  });

  test("posts notice token to /api/system/announcements/legacy-translator-stopped and returns 'confirmed'", async () => {
    let postedBody = "";
    let postedHeaders: Record<string, string> = {};
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/announcements")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                action: "confirm_legacy_translator_stopped",
                action_token: TOKEN,
                text: "AI translation is paused",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/api/system/announcements/legacy-translator-stopped")) {
        postedBody = String(init.body ?? "");
        postedHeaders = init.headers ?? {};
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    }) as any;

    const result = await confirmLegacyTranslatorStopped({
      apiKey: "BZKEY",
      base: "http://bz.test",
    });
    expect(result).toBe("confirmed");
    expect(postedBody).toBe(`notice=${TOKEN}`);
    expect(postedHeaders["X-API-KEY"]).toBe("BZKEY");
  });

  test("returns 'still_active' on HTTP 409 without throwing", async () => {
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.endsWith("/api/system/announcements")) {
        return new Response(
          JSON.stringify({
            data: [{ text: "AI paused", action: "confirm_legacy_translator_stopped", action_token: TOKEN }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ message: "still active" }), { status: 409 });
    }) as any;

    const result = await confirmLegacyTranslatorStopped({ apiKey: "K", base: "http://bz.test" });
    expect(result).toBe("still_active");
  });

  test("polls briefly until the drain watcher publishes the notice when pollTimeoutMs > 0", async () => {
    let polls = 0;
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.endsWith("/api/system/announcements")) {
        polls += 1;
        const data =
          polls >= 2
            ? [{ text: "AI paused", action: "confirm_legacy_translator_stopped", action_token: TOKEN }]
            : [];
        return new Response(JSON.stringify({ data }), { status: 200 });
      }
      if (u.endsWith("/api/system/announcements/legacy-translator-stopped")) {
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    }) as any;

    const result = await confirmLegacyTranslatorStopped({
      apiKey: "K",
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
    });
    expect(result).toBe("confirmed");
    expect(polls).toBe(2);
  });

  test("throws on HTTP 401 from /api/system/announcements instead of returning none", async () => {
    globalThis.fetch = (async () => new Response("Unauthorized", { status: 401 })) as any;
    await expect(
      confirmLegacyTranslatorStopped({ apiKey: "BAD", base: "http://bz.test" }),
    ).rejects.toThrow(/401/);
  });

  test("enforces a single total deadline across the initial request and subsequent polls", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 35));
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as any;

    const start = Date.now();
    const result = await confirmLegacyTranslatorStopped({
      apiKey: "K",
      base: "http://bz.test",
      pollTimeoutMs: 60,
      pollIntervalMs: 10,
    });
    const elapsed = Date.now() - start;
    expect(result).toBe("none");
    expect(calls).toBeLessThanOrEqual(2);
    expect(elapsed).toBeLessThan(200);
  });

  test("retries transient 503 during polling and succeeds once Bazarr+ responds", async () => {
    let polls = 0;
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.endsWith("/api/system/announcements")) {
        polls += 1;
        if (polls === 1) return new Response("booting", { status: 503 });
        return new Response(
          JSON.stringify({
            data: [{ text: "AI paused", action: "confirm_legacy_translator_stopped", action_token: TOKEN }],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/api/system/announcements/legacy-translator-stopped")) {
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    }) as any;

    const logs: string[] = [];
    const res = await confirmLegacyTranslatorStopped({
      apiKey: "K",
      base: "http://bz.test",
      pollTimeoutMs: 500,
      pollIntervalMs: 5,
      log: (m) => logs.push(m),
    });
    expect(res).toBe("confirmed");
    expect(polls).toBe(2);
    expect(logs.some((m) => m.includes("Confirmed legacy"))).toBe(true);
  });

  test("does NOT return 'none' when a clean 200 empty read is followed by 503 errors through the deadline", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response("service unavailable", { status: 503 });
    }) as any;

    await expect(
      confirmLegacyTranslatorStopped({
        apiKey: "K",
        base: "http://bz.test",
        pollTimeoutMs: 60,
        pollIntervalMs: 5,
      }),
    ).rejects.toThrow(/503/);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  test("treats malformed announcement rows (empty {}, bad action type, missing/non-hex token, mixed valid+bad) as read errors instead of returning 'none'", async () => {
    const validNotice = {
      text: "AI translation is paused",
      action: "confirm_legacy_translator_stopped",
      action_token: TOKEN,
    };
    const badPayloads: unknown[][] = [
      [{}],
      [{ action: 123 }],
      [{ text: "Notice", action: 123 }],
      [{ text: "AI paused", action: "confirm_legacy_translator_stopped" }],
      [{ text: "   ", action: "confirm_legacy_translator_stopped", action_token: TOKEN }],
      [{ text: "AI paused", action: "confirm_legacy_translator_stopped", action_token: "not-a-valid-32-char-hex-token!!!" }],
      [null],
      // Mixed payload: a valid confirmation notice followed by a malformed object MUST still reject!
      [validNotice, {}],
    ];
    for (const rows of badPayloads) {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ data: rows }), { status: 200 })) as any;

      await expect(
        confirmLegacyTranslatorStopped({
          apiKey: "K",
          base: "http://bz.test",
          pollTimeoutMs: 40,
          pollIntervalMs: 5,
        }),
      ).rejects.toThrow(/invalid action_token|malformed announcement row|without valid text|invalid action type|empty text/);
    }
  });

  test("rejects unexpected HTTP 200 on confirmation POST (requires exact HTTP 204)", async () => {
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.endsWith("/api/system/announcements")) {
        return new Response(
          JSON.stringify({
            data: [{ text: "AI paused", action: "confirm_legacy_translator_stopped", action_token: TOKEN }],
          }),
          { status: 200 },
        );
      }
      return new Response("unexpected ok", { status: 200 });
    }) as any;

    await expect(
      confirmLegacyTranslatorStopped({ apiKey: "K", base: "http://bz.test" }),
    ).rejects.toThrow(/HTTP 200/);
  });

  test("enforces the total deadline through the confirmation POST (aborts delayed POST)", async () => {
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/announcements")) {
        return new Response(
          JSON.stringify({
            data: [{ text: "AI paused", action: "confirm_legacy_translator_stopped", action_token: TOKEN }],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/api/system/announcements/legacy-translator-stopped")) {
        return await new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(new Response(null, { status: 204 })), 500);
          init.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(init.signal.reason ?? new Error("aborted"));
          });
        });
      }
      return new Response("not found", { status: 404 });
    }) as any;

    const start = Date.now();
    await expect(
      confirmLegacyTranslatorStopped({
        apiKey: "K",
        base: "http://bz.test",
        pollTimeoutMs: 40,
        pollIntervalMs: 5,
      }),
    ).rejects.toThrow();
    expect(Date.now() - start).toBeLessThan(250);
  });
});

describe("configureBazarrSportarr", () => {
  const origFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  test("registers native Sportarr instance and enables use_sportarr when none exists", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      calls.push({ url: u, method, body: typeof init?.body === "string" ? init.body : undefined });
      if (u.endsWith("/api/system/status")) {
        return new Response(JSON.stringify({ data: {} }), { status: 200 });
      }
      if (u.endsWith("/api/system/arr-instances?kind=sportarr")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (u.endsWith("/api/system/arr-instances") && method === "POST") {
        return new Response(JSON.stringify({ id: 1, kind: "sportarr" }), { status: 201 });
      }
      if (u.endsWith("/api/system/settings") && method === "POST") {
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    }) as any;

    await expect(
      configureBazarrSportarr({
        bazarrApiKey: "BZKEY",
        sportarrApiKey: "SPKEY",
        base: "http://bz.test",
      }),
    ).resolves.toBe("configured");

    const createCall = calls.find((c) => c.url.endsWith("/api/system/arr-instances") && c.method === "POST");
    expect(createCall).toBeDefined();
    expect(JSON.parse(createCall!.body!)).toMatchObject({
      kind: "sportarr",
      name: "Sportarr",
      ip: "sportarr",
      port: 1867,
      api_key: "SPKEY",
      enabled: true,
      is_default: true,
    });

    const settingsCall = calls.find((c) => c.url.endsWith("/api/system/settings") && c.method === "POST");
    expect(settingsCall).toBeDefined();
    expect(new URLSearchParams(settingsCall!.body!).get("settings-general-use_sportarr")).toBe("true");
  });

  test("returns exists without modifying settings when a Sportarr instance already exists", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: any, init: any) => {
      const u = String(url);
      calls.push(`${init?.method ?? "GET"} ${u}`);
      if (u.endsWith("/api/system/status")) {
        return new Response(JSON.stringify({ data: {} }), { status: 200 });
      }
      if (u.endsWith("/api/system/arr-instances?kind=sportarr")) {
        return new Response(JSON.stringify([{ id: 1, kind: "sportarr", name: "Sportarr" }]), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as any;

    await expect(
      configureBazarrSportarr({
        bazarrApiKey: "BZKEY",
        sportarrApiKey: "SPKEY",
        base: "http://bz.test",
      }),
    ).resolves.toBe("exists");
    expect(calls.some((c) => c.startsWith("POST "))).toBe(false);
  });
});
