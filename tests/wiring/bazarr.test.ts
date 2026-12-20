import { describe, expect, test, afterEach } from "bun:test";
import {
  configureBazarrLanguages,
  confirmLegacyTranslatorStopped,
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
});

describe("confirmLegacyTranslatorStopped", () => {
  const orig = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = orig;
  });

  const TOKEN = "0123456789abcdef0123456789abcdef";

  test("returns 'none' when no legacy translator announcement is present", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ text: "Other notice" }] }), { status: 200 })) as any;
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

    const logs: string[] = [];
    const result = await confirmLegacyTranslatorStopped({
      apiKey: "BZKEY",
      base: "http://bz.test",
      log: (m) => logs.push(m),
    });
    expect(result).toBe("confirmed");
    expect(postedBody).toBe(`notice=${TOKEN}`);
    expect(postedHeaders["X-API-KEY"]).toBe("BZKEY");
    expect(logs.some((l) => l.includes("Confirmed legacy"))).toBe(true);
  });

  test("returns 'still_active' on HTTP 409 without throwing", async () => {
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.endsWith("/api/system/announcements")) {
        return new Response(
          JSON.stringify({
            data: [{ action: "confirm_legacy_translator_stopped", action_token: TOKEN }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ message: "still active" }), { status: 409 });
    }) as any;

    const result = await confirmLegacyTranslatorStopped({ apiKey: "K", base: "http://bz.test" });
    expect(result).toBe("still_active");
  });
});
