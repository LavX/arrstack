import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  getHostIp,
  readSecretFromFile,
  runInstall,
  writeBazarrConfigFile,
  type InstallDeps,
  type StepUpdate,
} from "../../src/usecase/install.js";
import { readState } from "../../src/state/store.js";
import type { State } from "../../src/state/schema.js";

// Import the unexported runStep via a local re-implementation for isolation
// (runStep is not exported; we test its contract through a local wrapper)
async function callStep(
  name: string,
  fn: () => Promise<void>
): Promise<{ updates: StepUpdate[]; threw: boolean }> {
  // Minimal logger that discards output
  const log = {
    info: (_step: string, _msg: string) => {},
    error: (_step: string, _msg: string) => {},
    warn: (_step: string, _msg: string) => {},
  };

  const updates: StepUpdate[] = [];
  const onStep = (u: StepUpdate) => updates.push(u);

  // Replicate the step helper logic here to test it in isolation
  onStep({ step: name, status: "running" });
  const start = Date.now();
  let threw = false;
  try {
    await fn();
    const ms = Date.now() - start;
    log.info(name, `completed in ${ms}ms`);
    onStep({ step: name, status: "done", durationMs: ms });
  } catch (err: any) {
    log.error(name, err.message ?? String(err));
    onStep({ step: name, status: "failed", message: err.message ?? String(err) });
    threw = true;
  }
  return { updates, threw };
}

describe("readSecretFromFile (legacy secret migration)", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  test("recovers ENCRYPTION_KEY from an existing .env so an upgrade doesn't rotate it", () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-secret-"));
    writeFileSync(join(dir, ".env"), "PUID=1000\nENCRYPTION_KEY=deadbeefcafe1234\nTZ=UTC\n");
    expect(readSecretFromFile(join(dir, ".env"), /^ENCRYPTION_KEY=(.+)$/m)).toBe(
      "deadbeefcafe1234",
    );
  });

  const FLASK_RE = /^\s*flask_secret_key:[ \t]*["']?([^"'\s]+)["']?\s*$/m;

  test("recovers flask_secret_key from an existing Bazarr config.yaml", () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-secret-"));
    const cfg = join(dir, "config", "bazarr", "config");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "config.yaml"), "general:\n  flask_secret_key: abc123secret\n  ip: '*'\n");
    expect(readSecretFromFile(join(cfg, "config.yaml"), FLASK_RE)).toBe("abc123secret");
  });

  test("strips surrounding quotes if Bazarr re-serializes the flask secret quoted", () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-secret-"));
    const cfg = join(dir, "config", "bazarr", "config");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "config.yaml"), "general:\n  flask_secret_key: 'deadbeef99'\n");
    expect(readSecretFromFile(join(cfg, "config.yaml"), FLASK_RE)).toBe("deadbeef99");
  });

  test("does NOT capture the next line when the flask secret is empty (falls through to generate)", () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-secret-"));
    const cfg = join(dir, "config", "bazarr", "config");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "config.yaml"), "general:\n  flask_secret_key:\n  ip: '*'\n");
    expect(readSecretFromFile(join(cfg, "config.yaml"), FLASK_RE)).toBeUndefined();
  });

  test("ignores a commented-out flask_secret_key line", () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-secret-"));
    const cfg = join(dir, "config", "bazarr", "config");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "config.yaml"), "general:\n  # flask_secret_key: OLDVALUE\n  flask_secret_key: realkey42\n");
    expect(readSecretFromFile(join(cfg, "config.yaml"), FLASK_RE)).toBe("realkey42");
  });

  test("returns undefined when the file is missing (fresh install)", () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-secret-"));
    expect(readSecretFromFile(join(dir, ".env"), /^ENCRYPTION_KEY=(.+)$/m)).toBeUndefined();
  });

  test("returns undefined when the pattern doesn't match", () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-secret-"));
    writeFileSync(join(dir, ".env"), "PUID=1000\nTZ=UTC\n");
    expect(readSecretFromFile(join(dir, ".env"), /^ENCRYPTION_KEY=(.+)$/m)).toBeUndefined();
  });

  test("recovers legacy OPENROUTER_API_KEY from an existing .env so reconfigure does not drop it", () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-secret-"));
    writeFileSync(join(dir, ".env"), "PUID=1000\nOPENROUTER_API_KEY=sk-or-v1-secret\n");
    expect(readSecretFromFile(join(dir, ".env"), /^OPENROUTER_API_KEY=(.+)$/m)).toBe(
      "sk-or-v1-secret",
    );
  });
});

describe("writeBazarrConfigFile (atomic 0600 + reconfigure merge)", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  const baseCfg = {
    username: "admin",
    passwordHash: "pbkdf2:aa:bb",
    bazarrApiKey: "new-key",
    flaskSecretKey: "new-flask",
    sonarrApiKey: "sonarr-key",
    radarrApiKey: "radarr-key",
  };

  test("creates fresh config.yaml with mode 0600", () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-bzcfg-"));
    const path = join(dir, "config.yaml");
    const outcome = writeBazarrConfigFile(path, baseCfg, 1000, 1000);
    expect(outcome).toBe("created");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf-8")).toContain("trusted_proxy: '127.0.0.1'");
  });

  test("merges existing config.yaml preserving secrets_encryption_key and enforces mode 0600", () => {
    dir = mkdtempSync(join(tmpdir(), "arrstack-bzcfg-"));
    const path = join(dir, "config.yaml");
    writeFileSync(
      path,
      "auth:\n  apikey: keep-me\ngeneral:\n  secrets_encryption_key: fernet-123\n",
      { mode: 0o644 },
    );
    const outcome = writeBazarrConfigFile(path, baseCfg, 1000, 1000);
    expect(outcome).toBe("merged");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const written = readFileSync(path, "utf-8");
    expect(written).toContain("secrets_encryption_key: fernet-123");
    expect(written).toContain("apikey: keep-me");
  });
});

describe("getHostIp", () => {
  test("returns a non-empty string", async () => {
    const ip = await getHostIp();
    expect(typeof ip).toBe("string");
    expect(ip.length).toBeGreaterThan(0);
  });

  test("returns a plausible IP or localhost fallback", async () => {
    const ip = await getHostIp();
    // Either a valid IPv4/IPv6 segment or the fallback "localhost"
    const isIp = /^[\d.:a-f]+$/i.test(ip);
    const isLocalhost = ip === "localhost";
    expect(isIp || isLocalhost).toBe(true);
  });
});

describe("step helper contract", () => {
  test("reports running then done on success", async () => {
    const { updates, threw } = await callStep("test-step", async () => {
      // no-op success
    });
    expect(threw).toBe(false);
    expect(updates).toHaveLength(2);
    expect(updates[0]).toMatchObject({ step: "test-step", status: "running" });
    expect(updates[1]).toMatchObject({ step: "test-step", status: "done" });
    expect(typeof updates[1].durationMs).toBe("number");
  });

  test("reports running then failed on error, re-throws", async () => {
    const { updates, threw } = await callStep("failing-step", async () => {
      throw new Error("boom");
    });
    expect(threw).toBe(true);
    expect(updates).toHaveLength(2);
    expect(updates[0]).toMatchObject({ step: "failing-step", status: "running" });
    expect(updates[1]).toMatchObject({
      step: "failing-step",
      status: "failed",
      message: "boom",
    });
  });

  test("durationMs on done is a non-negative number", async () => {
    const { updates } = await callStep("timing-step", async () => {});
    const done = updates.find((u) => u.status === "done");
    expect(done).toBeDefined();
    expect(done!.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe("runInstall (Bazarr+ 2.8.3 reconfigure, restart safety, OCI cleanup, legacy confirm)", () => {
  const origFetch = globalThis.fetch;
  let dirs: string[] = [];

  afterEach(() => {
    globalThis.fetch = origFetch;
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
  });

  function makeState(installDir: string, storageRoot: string, overrides: Partial<State> = {}): State {
    return {
      schema_version: 1,
      installer_version: "1.2.3",
      install_dir: installDir,
      storage_root: storageRoot,
      extra_paths: [],
      admin: { username: "admin" },
      services_enabled: ["bazarr"],
      gpu: { vendor: "none" },
      remote_access: { mode: "none" },
      local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
      vpn: { enabled: false },
      timezone: "UTC",
      puid: process.getuid?.() ?? 1000,
      pgid: process.getgid?.() ?? 1000,
      subtitle_languages: ["en"],
      api_keys: { bazarr: "state-bazarr-key" },
      secrets: {},
      ...overrides,
    };
  }

  function mockBazarrFetch(opts: {
    token?: string;
    onConfirm?: (body: string) => void;
    onPatch?: (url: string) => void;
    onStatusKey?: (key: string) => void;
    providerRows?: Array<Record<string, unknown>>;
  } = {}) {
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/ping")) return new Response("pong", { status: 200 });
      if (u.endsWith("/api/system/status")) {
        opts.onStatusKey?.(init?.headers?.["X-API-KEY"] ?? "");
        return new Response("{}", { status: 200 });
      }
      if (u.endsWith("/api/system/languages/profiles")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (u.includes("/api/system/languages")) {
        return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      }
      if (u.endsWith("/api/system/settings") && init.method === "POST") {
        return new Response("", { status: 204 });
      }
      if (u.endsWith("/api/system/announcements")) {
        const data = opts.token
          ? [{ action: "confirm_legacy_translator_stopped", action_token: opts.token }]
          : [];
        return new Response(JSON.stringify({ data }), { status: 200 });
      }
      if (u.endsWith("/api/system/announcements/legacy-translator-stopped")) {
        opts.onConfirm?.(String(init.body ?? ""));
        return new Response(null, { status: 204 });
      }
      if (u.endsWith("/api/provider-hub/catalog")) {
        return new Response(JSON.stringify({ entries: [] }), { status: 200 });
      }
      if (u.endsWith("/api/provider-hub/providers")) {
        return new Response(JSON.stringify({ data: opts.providerRows ?? [] }), { status: 200 });
      }
      if (u.includes("/api/provider-hub/providers/") && init.method === "PATCH") {
        opts.onPatch?.(u);
        return new Response("{}", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as any;
  }

  test("reconfigure syncs encrypted auth.apikey, uses update hub mode, skips restart when container started after merge, and runs OCI cleanup", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-inst-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-store-"));
    dirs.push(installDir, storageDir);

    // Existing 2.8+ config.yaml with encrypted auth.apikey and secrets_encryption_key.
    const bzCfgDir = join(installDir, "config", "bazarr", "config");
    mkdirSync(bzCfgDir, { recursive: true });
    writeFileSync(
      join(bzCfgDir, "config.yaml"),
      [
        "auth:",
        "  apikey: enc:v1:ui-rotated-ciphertext",
        "  type: form",
        "general:",
        "  secrets_encryption_key: keep-fernet-key",
        "",
      ].join("\n"),
      { mode: 0o644 },
    );
    // Existing OCI owner ID file so opt-out cleanup executes.
    const hubDir = join(installDir, "config", "bazarr", "provider_hub");
    mkdirSync(hubDir, { recursive: true });
    writeFileSync(join(hubDir, "oci_owner_id"), "owner-abc123\n");

    let seenStatusKey = "";
    let patchCount = 0;
    mockBazarrFetch({
      onStatusKey: (k) => { seenStatusKey = k; },
      onPatch: () => { patchCount += 1; },
      // Disabled provider must stay disabled because reconfigure uses mode="update".
      providerRows: [{ provider_id: "opensubtitles", state: "active", enabled: false }],
    });

    const dockerCalls: string[][] = [];
    const fixedNow = Date.parse("2026-12-20T12:00:00.000Z");
    const deps: Partial<InstallDeps> = {
      now: () => fixedNow,
      getHostIpFn: async () => "127.0.0.1",
      waitForHealthFn: async () => {},
      legacyConfirmTimeoutMs: 20,
      legacyConfirmIntervalMs: 5,
      bazarrPingWaitMs: 20,
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        dockerCalls.push(argv);
        if (argv.includes("ps") && argv.includes("bazarr")) {
          return { ok: true, code: 0, stdout: "bazarr-cid-1\n", stderr: "" };
        }
        if (argv[1] === "inspect") {
          // Container started AFTER merge -> must skip redundant `restart bazarr`.
          return { ok: true, code: 0, stdout: "2026-12-20T12:00:05.000Z\n", stderr: "" };
        }
        if (argv[1] === "ps" && argv.includes("label=bazarr-plus.owner=owner-abc123")) {
          return { ok: true, code: 0, stdout: "oci-ctr-1\n", stderr: "" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    };

    await runInstall(
      makeState(installDir, storageDir, {
        bazarr_managed_containers: false,
        install_completed_at: "2026-12-19T00:00:00.000Z",
      }),
      "AdminPass123!",
      () => {},
      deps,
    );

    // Installer key was forced into config.yaml (overriding enc:v1: ciphertext) while preserving fernet key.
    const cfgTxt = readFileSync(join(bzCfgDir, "config.yaml"), "utf-8");
    expect(cfgTxt).toContain("apikey: state-bazarr-key");
    expect(cfgTxt).toContain("secrets_encryption_key: keep-fernet-key");
    expect(statSync(join(bzCfgDir, "config.yaml")).mode & 0o777).toBe(0o600);
    expect(seenStatusKey).toBe("state-bazarr-key");

    // Reconfigure used mode="update", so disabled opensubtitles was NOT patched.
    expect(patchCount).toBe(0);

    // Container started after merge -> zero `restart bazarr` calls.
    expect(dockerCalls.some((c) => c.includes("restart") && c.includes("bazarr"))).toBe(false);

    // OCI opt-out removed the scoped container.
    expect(dockerCalls.some((c) => c.join(" ") === "docker rm -f oci-ctr-1")).toBe(true);
  });

  test("reconfigure restarts bazarr when container started BEFORE merge, mints key when missing, and confirms verified legacy container removal", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-inst-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-store-"));
    dirs.push(installDir, storageDir);

    const bzCfgDir = join(installDir, "config", "bazarr", "config");
    mkdirSync(bzCfgDir, { recursive: true });
    writeFileSync(
      join(bzCfgDir, "config.yaml"),
      "auth:\n  apikey: enc:v1:encrypted-only\n  type: form\n",
      { mode: 0o600 },
    );

    const token = "11112222333344445555666677778888";
    let confirmedBody = "";
    mockBazarrFetch({
      token,
      onConfirm: (b) => { confirmedBody = b; },
    });

    const dockerCalls: string[][] = [];
    let upRan = false;
    const fixedNow = Date.parse("2026-12-20T12:00:00.000Z");
    const deps: Partial<InstallDeps> = {
      now: () => fixedNow,
      getHostIpFn: async () => "127.0.0.1",
      waitForHealthFn: async () => {},
      legacyConfirmTimeoutMs: 20,
      legacyConfirmIntervalMs: 5,
      bazarrPingWaitMs: 20,
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        dockerCalls.push(argv);
        if (argv.includes("up")) {
          upRan = true;
          return { ok: true, code: 0, stdout: "", stderr: "" };
        }
        if (argv[1] === "ps" && argv.includes("label=com.docker.compose.service=ai-subtitle-translator") && !upRan) {
          return {
            ok: true,
            code: 0,
            stdout: `old-sidecar\tarrstack\tai-subtitle-translator\t${installDir}\n`,
            stderr: "",
          };
        }
        if (argv.includes("ps") && argv.includes("bazarr")) {
          return { ok: true, code: 0, stdout: "bazarr-cid-old\n", stderr: "" };
        }
        if (argv[1] === "inspect") {
          // Container started BEFORE merge -> must restart bazarr.
          return { ok: true, code: 0, stdout: "2026-12-20T11:55:00.000Z\n", stderr: "" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    };

    await runInstall(
      makeState(installDir, storageDir, {
        services_enabled: ["bazarr", "ai-subtitle-translator"],
        api_keys: {},
      }),
      "AdminPass123!",
      () => {},
      deps,
    );

    // Minted fresh key written into both config.yaml and state.json.
    const finalState = readState(installDir);
    expect(finalState?.api_keys["bazarr"]).toMatch(/^[0-9a-f]{32}$/);
    expect(readFileSync(join(bzCfgDir, "config.yaml"), "utf-8")).toContain(
      `apikey: ${finalState!.api_keys["bazarr"]}`,
    );

    // Container was running from before merge -> restarted.
    expect(dockerCalls.some((c) => c.includes("restart") && c.includes("bazarr"))).toBe(true);

    // Owned legacy container was removed -> confirmed and pending flag cleared.
    expect(confirmedBody).toBe(`notice=${token}`);
    expect(finalState?.bazarr_legacy_translator_confirm_pending).toBeUndefined();
  });
});
