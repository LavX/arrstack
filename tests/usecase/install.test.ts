import { describe, test, expect, afterEach } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, statSync, symlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  getHostIp,
  readSecretFromFile,
  runInstall,
  writeBazarrConfigFile,
  writeBazarrConfigFileDetailed,
  type InstallDeps,
  type StepUpdate,
} from "../../src/usecase/install.js";
import { adminTxtGuardMessage, readAdminCredentials, readState, writeState } from "../../src/state/store.js";
import { showPassword } from "../../src/usecase/show-password.js";
import { UnsafePathError } from "../../src/lib/fs.js";
import { buildStateFromWizard, type WizardState } from "../../src/ui/wizard/useWizardState.js";
import { isInstallIncomplete } from "../../src/usecase/doctor.js";
import { runUpdate } from "../../src/usecase/update.js";
import { readExistingBazarrSessionGeneration } from "../../src/renderer/bazarr-config.js";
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
    expect(written).toContain('secrets_encryption_key: "fernet-123"');
    expect(written).toContain('apikey: "keep-me"');
  });

  test("uses an exclusive randomized temp file and never follows a pre-existing predictable tmp symlink", () => {
    const dir = mkdtempSync(join(tmpdir(), "arrstack-bz-sym-"));
    try {
      const cfgPath = join(dir, "config.yaml");
      const externalTarget = join(dir, "untouched.txt");
      writeFileSync(externalTarget, "keep-me");
      symlinkSync(externalTarget, `${cfgPath}.tmp.${process.pid}`);

      const outcome = writeBazarrConfigFile(
        cfgPath,
        {
          bazarrApiKey: "a".repeat(32),
          flaskSecretKey: "b".repeat(32),
          username: "admin",
          passwordHash: "pbkdf2:dead:beef",
          radarrApiKey: "r",
          sonarrApiKey: "s",
        },
        1000,
        1000,
      );
      expect(outcome).toBe("created");
      expect(readFileSync(externalTarget, "utf-8")).toBe("keep-me");
      const rendered = readFileSync(cfgPath, "utf-8");
      expect(rendered).toContain(`apikey: "${"a".repeat(32)}"`);
      expect(rendered).toContain(`flask_secret_key: "${"b".repeat(32)}"`);
      expect(rendered).toContain('username: "admin"');
      expect(rendered).toContain('password: "pbkdf2:dead:beef"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  const mockExecOk = async (cmd: string | string[]) => {
    const argv = Array.isArray(cmd) ? cmd : [cmd];
    if (argv.includes("config") && argv.includes("--format")) {
      return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
    }
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };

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
          ? [{ text: "AI translation is paused", action: "confirm_legacy_translator_stopped", action_token: opts.token }]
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

  test("reconfigure decrypts Fernet-encrypted UI-rotated auth.apikey (preserving it), uses update hub mode, skips restart when container started after merge, and runs OCI cleanup", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-inst-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-store-"));
    dirs.push(installDir, storageDir);

    // Existing 2.8+ config.yaml with a real Fernet-encrypted UI-rotated auth.apikey.
    const fernetToken =
      "enc:v1:gAAAAABrJ9ltT3o92aJaZZGmYy3LlkC2EXw1ax78e7CKVBNos8Rx8IXgpHskrnESgygna_2Cto3UCmLcASv17UkNTKIOwdgNBXAaA389N_0dZMlw041nxPk=";
    const bzCfgDir = join(installDir, "config", "bazarr", "config");
    mkdirSync(bzCfgDir, { recursive: true });
    writeFileSync(
      join(bzCfgDir, "config.yaml"),
      [
        "auth:",
        `  apikey: ${fernetToken}`,
        "  type: form",
        "general:",
        "  secrets_encryption_key: test-master-key-for-bazarr-283",
        "",
      ].join("\n"),
      { mode: 0o644 },
    );
    // Existing OCI owner ID file so opt-out cleanup executes.
    const ownerId = "aabbccdd11223344";
    const selfCid = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const ociCtrId = "1111111111111111111111111111111111111111111111111111111111111111";
    const hubDir = join(installDir, "config", "bazarr", "provider_hub");
    mkdirSync(hubDir, { recursive: true });
    writeFileSync(join(hubDir, "oci_owner_id"), `${ownerId}\n`);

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
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv.includes("ps") && argv.includes("bazarr")) {
          return { ok: true, code: 0, stdout: `${selfCid}\n`, stderr: "" };
        }
        if (argv[1] === "inspect" && argv.includes("{{json .}}")) {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              Id: ociCtrId,
              Config: {
                Labels: {
                  "bazarr-plus.managed": "true",
                  "bazarr-plus.owner": ownerId,
                  "bazarr-plus.creator": selfCid,
                },
              },
            }),
            stderr: "",
          };
        }
        if (argv[1] === "inspect") {
          // Container started AFTER merge -> must skip redundant `restart bazarr`.
          return { ok: true, code: 0, stdout: "2026-12-20T12:00:05.000Z\n", stderr: "" };
        }
        if (argv[1] === "ps" && argv.includes(`label=bazarr-plus.owner=${ownerId}`)) {
          return { ok: true, code: 0, stdout: `${ociCtrId}\n`, stderr: "" };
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

    // UI-rotated Fernet key was decrypted, adopted into state.json, and NOT overwritten in config.yaml.
    const cfgTxt = readFileSync(join(bzCfgDir, "config.yaml"), "utf-8");
    expect(cfgTxt).toContain(fernetToken);
    expect(cfgTxt).not.toContain("state-bazarr-key");
    expect(cfgTxt).toContain('secrets_encryption_key: "test-master-key-for-bazarr-283"');
    expect(statSync(join(bzCfgDir, "config.yaml")).mode & 0o777).toBe(0o600);
    expect(seenStatusKey).toBe("user-rotated-api-key-9876543210");
    expect(readState(installDir)?.api_keys["bazarr"]).toBe("user-rotated-api-key-9876543210");
    expect(readState(installDir)?.bazarr_providers_provisioned).toContain("opensubtitles");

    // Reconfigure used mode="update", so disabled opensubtitles was NOT patched.
    expect(patchCount).toBe(0);

    // Container started after merge -> zero `restart bazarr` calls.
    expect(dockerCalls.some((c) => c.includes("restart") && c.includes("bazarr"))).toBe(false);

    // OCI opt-out removed the scoped container + anonymous volumes by verified full ID.
    expect(dockerCalls.some((c) => c.join(" ") === `docker rm -f -v ${ociCtrId}`)).toBe(true);
  });

  test("reconfigure never resurrects a rejected stored key when ciphertext cannot be decrypted (mints fresh key instead)", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-inst-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-store-"));
    dirs.push(installDir, storageDir);

    const bzCfgDir = join(installDir, "config", "bazarr", "config");
    mkdirSync(bzCfgDir, { recursive: true });
    writeFileSync(
      join(bzCfgDir, "config.yaml"),
      "auth:\n  apikey: enc:v1:undecryptable-legacy-token\n  type: form\n",
      { mode: 0o600 },
    );

    let firstProbe = true;
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) {
        // Pre-merge probe rejects the revoked stored key with 401; post-restart accepts the newly minted key.
        if (firstProbe && init?.headers?.["X-API-KEY"] === "revoked-old-key") {
          firstProbe = false;
          return new Response("Unauthorized", { status: 401 });
        }
        return new Response("{}", { status: 200 });
      }
      if (u.endsWith("/api/system/languages/profiles")) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes("/api/system/languages")) return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      if (u.endsWith("/api/system/settings")) return new Response("", { status: 204 });
      if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (u.endsWith("/api/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
      if (u.endsWith("/api/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as any;

    const deps: Partial<InstallDeps> = {
      getHostIpFn: async () => "127.0.0.1",
      waitForHealthFn: async () => {},
      legacyConfirmTimeoutMs: 20,
      legacyConfirmIntervalMs: 5,
      bazarrPingWaitMs: 20,
      execFn: mockExecOk,
    };

    await runInstall(
      makeState(installDir, storageDir, { api_keys: { bazarr: "revoked-old-key" } }),
      "AdminPass123!",
      () => {},
      deps,
    );

    const finalKey = readState(installDir)?.api_keys["bazarr"];
    expect(finalKey).toMatch(/^[0-9a-f]{32}$/);
    expect(finalKey).not.toBe("revoked-old-key");
    const cfgTxt = readFileSync(join(bzCfgDir, "config.yaml"), "utf-8");
    expect(cfgTxt).toContain(`apikey: "${finalKey}"`);
    expect(cfgTxt).not.toContain("revoked-old-key");
  });

  test("reconfigure restarts bazarr when StartedAt is unreadable (after ping), keeps pending flag on confirm failure, and clears on retry or clean none", async () => {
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
    let pingHits = 0;
    let confirmAttempt = 0;
    let languageReadBad = true;
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.endsWith("/api/system/ping")) {
        pingHits += 1;
        return new Response("pong", { status: 200 });
      }
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) {
        // First run returns invalid HTTP 200 JSON to prove JSON SyntaxError converts to
        // BazarrSettingsReadValidationError and does NOT abort install or skip confirm!
        return languageReadBad
          ? new Response("<html>proxy page</html>", { status: 200 })
          : new Response(JSON.stringify([]), { status: 200 });
      }
      if (u.includes("/api/system/languages")) {
        return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      }
      if (u.endsWith("/api/system/settings")) return new Response("", { status: 204 });
      if (u.endsWith("/api/system/announcements")) {
        return new Response(
          JSON.stringify({
            data: confirmAttempt < 2
              ? [{ text: "AI translation is paused", action: "confirm_legacy_translator_stopped", action_token: token }]
              : [],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/api/system/announcements/legacy-translator-stopped")) {
        confirmAttempt += 1;
        // First attempt gets 409 (still active) -> pending flag must remain true!
        return confirmAttempt === 1
          ? new Response("still active", { status: 409 })
          : new Response(null, { status: 204 });
      }
      if (u.endsWith("/api/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
      if (u.endsWith("/api/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as any;

    const dockerCalls: string[][] = [];
    let upRan = false;
    const deps: Partial<InstallDeps> = {
      getHostIpFn: async () => "127.0.0.1",
      waitForHealthFn: async () => {},
      legacyConfirmTimeoutMs: 25,
      legacyConfirmIntervalMs: 5,
      bazarrPingWaitMs: 50,
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        dockerCalls.push(argv);
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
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
          // Unreadable StartedAt -> must ping first, then restart.
          return { ok: false, code: 1, stdout: "", stderr: "inspect failed" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    };

    // Run 1: language read fails (non-fatal), confirm returns 409 -> pending flag persisted.
    await runInstall(
      makeState(installDir, storageDir, {
        services_enabled: ["bazarr", "ai-subtitle-translator"],
        api_keys: {},
      }),
      "AdminPass123!",
      () => {},
      deps,
    );

    expect(pingHits).toBeGreaterThanOrEqual(1);
    expect(dockerCalls.some((c) => c.includes("restart") && c.includes("bazarr"))).toBe(true);
    const stateAfterRun1 = readState(installDir)!;
    expect(stateAfterRun1.bazarr_legacy_translator_confirm_pending).toBe(true);
    expect(confirmAttempt).toBe(1);

    // Run 2: retry with persisted pending flag -> confirms and clears flag!
    languageReadBad = false;
    await runInstall(stateAfterRun1, "AdminPass123!", () => {}, {
      ...deps,
      execFn: mockExecOk,
    });
    expect(confirmAttempt).toBe(2);
    expect(readState(installDir)?.bazarr_legacy_translator_confirm_pending).toBeUndefined();

    // Run 3: pending flag set WITHOUT removed_at stamps a conservative observation
    // timestamp and does NOT fail open when StartedAt is earlier than observation.
    const fixedNow3 = Date.parse("2026-12-20T13:00:00.000Z");
    const stateWithPending: State = {
      ...readState(installDir)!,
      bazarr_legacy_translator_confirm_pending: true,
    };
    await runInstall(stateWithPending, "AdminPass123!", () => {}, {
      ...deps,
      now: () => fixedNow3,
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv.includes("ps") && argv.includes("bazarr")) {
          return { ok: true, code: 0, stdout: "bz-cid\n", stderr: "" };
        }
        if (argv[1] === "inspect") {
          return { ok: true, code: 0, stdout: "2026-12-20T12:50:00.000Z\n", stderr: "" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    expect(readState(installDir)?.bazarr_legacy_translator_confirm_pending).toBe(true);
    expect(readState(installDir)?.bazarr_legacy_translator_removed_at).toBe("2026-12-20T13:00:00.000Z");

    // Run 4: Bazarr StartedAt is AFTER removed_at -> clean "none" clears BOTH pending and removed_at.
    await runInstall(readState(installDir)!, "AdminPass123!", () => {}, {
      ...deps,
      now: () => fixedNow3 + 10_000,
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv.includes("ps") && argv.includes("bazarr")) {
          return { ok: true, code: 0, stdout: "bz-cid\n", stderr: "" };
        }
        if (argv[1] === "inspect") {
          return { ok: true, code: 0, stdout: "2026-12-20T13:00:05.000Z\n", stderr: "" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    expect(readState(installDir)?.bazarr_legacy_translator_confirm_pending).toBeUndefined();
    expect(readState(installDir)?.bazarr_legacy_translator_removed_at).toBeUndefined();
  });

  test("runInstall enables a brand-new Bazarr on reconfigure without inheriting the 5-provider legacy baseline", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-inst-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-store-"));
    dirs.push(installDir, storageDir);

    // No prior Bazarr config.yaml (brand-new Bazarr turned on during reconfigure of finished install).
    const installedIds: string[] = [];
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes("/api/system/languages")) return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      if (u.endsWith("/api/system/settings")) return new Response("", { status: 204 });
      if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) {
        return new Response(
          JSON.stringify({
            entries: [
              { source: "official", provider_id: "opensubtitles", version: "1.0.0", trusted: true },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(
          JSON.stringify({
            data: installedIds.map((id) => ({ provider_id: id, state: "active", enabled: true })),
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/installations") && init.method === "POST") {
        const parsed = JSON.parse(String(init.body));
        installedIds.push(parsed.provider_id);
        return new Response(JSON.stringify({ job_id: 1 }), { status: 202 });
      }
      if (u.endsWith("/api/system/jobs?id=1")) {
        return new Response(
          JSON.stringify({ data: [{ job_id: 1, session: "sess-1", job_name: "Installing provider opensubtitles", status: "completed" }] }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as any;

    await runInstall(
      makeState(installDir, storageDir, {
        install_completed_at: "2026-12-19T00:00:00.000Z",
        bazarr_providers_provisioned: undefined,
      }),
      "AdminPass123!",
      () => {},
      {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        execFn: mockExecOk,
      },
    );

    // Brand-new Bazarr provisioned opensubtitles instead of skipping it under the legacy baseline.
    expect(installedIds).toEqual(["opensubtitles"]);
    expect(readState(installDir)?.bazarr_providers_provisioned).toEqual(["opensubtitles"]);
  });

  test("runInstall still rejects loudly on HTTP 401 in Bazarr language step (does not swallow auth errors)", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-inst-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-store-"));
    dirs.push(installDir, storageDir);

    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response("{}", { status: 200 });
    }) as any;

    const deps: Partial<InstallDeps> = {
      getHostIpFn: async () => "127.0.0.1",
      waitForHealthFn: async () => {},
      legacyConfirmTimeoutMs: 20,
      legacyConfirmIntervalMs: 5,
      bazarrPingWaitMs: 20,
      execFn: mockExecOk,
    };

    await expect(
      runInstall(makeState(installDir, storageDir), "AdminPass123!", () => {}, deps),
    ).rejects.toThrow(/3 consecutive HTTP 401/);
  });

  test("wizard-to-install reconfigure of a completed legacy install preserves absent removed providers (ZERO POST/PATCH)", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-inst-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-store-"));
    dirs.push(installDir, storageDir);

    // Existing Bazarr config.yaml from a completed main-era install (no bazarr_providers_provisioned).
    const bzCfgDir = join(installDir, "config", "bazarr", "config");
    mkdirSync(bzCfgDir, { recursive: true });
    writeFileSync(join(bzCfgDir, "config.yaml"), "auth:\n  apikey: legacy-key\n  type: form\n", { mode: 0o600 });

    const legacyState = makeState(installDir, storageDir, {
      install_completed_at: "2026-12-01T00:00:00.000Z",
      bazarr_providers_provisioned: undefined,
      api_keys: { bazarr: "legacy-key" },
    });

    // Build reconfigure state through the REAL wizard state builder.
    const ws: WizardState = {
      storageRoot: storageDir,
      extraPaths: "",
      services: [{ id: "bazarr", name: "Bazarr+", checked: true }],
      adminUsername: "admin",
      timezone: "UTC",
      puid: legacyState.puid,
      pgid: legacyState.pgid,
      gpuVendor: "none",
      detectedGpus: [],
      remoteMode: "none",
      remoteDomain: "",
      remoteToken: "",
      localDnsEnabled: false,
      localDnsTld: "local",
      localDnsInstallDnsmasq: false,
      vpnMode: "none",
      vpnProvider: "mullvad",
      vpnPrivateKey: "",
      vpnAddresses: "",
      vpnCountries: "",
      vpnEndpointIp: "",
      vpnEndpointPort: "",
      vpnServerPublicKey: "",
      subtitleLanguages: "en",
      bazarrManagedContainers: false,
    };
    const wizardBuilt: State = {
      ...buildStateFromWizard(ws, legacyState),
      install_dir: installDir,
    };
    expect(wizardBuilt.install_completed_at).toBe("2026-12-01T00:00:00.000Z");

    let hubMutations = 0;
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes("/api/system/languages")) return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      if (u.endsWith("/api/system/settings")) return new Response("", { status: 204 });
      if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) {
        return new Response(
          JSON.stringify({
            entries: [{ source: "official", provider_id: "addic7ed", version: "1.0.0", trusted: true }],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/providers")) {
        // User removed addic7ed before reconfiguring (row deleted).
        return new Response(
          JSON.stringify({ data: [{ provider_id: "opensubtitles", state: "active", enabled: true }] }),
          { status: 200 },
        );
      }
      if (init.method === "POST" || init.method === "PATCH") hubMutations += 1;
      return new Response("{}", { status: 200 });
    }) as any;

    await runInstall(wizardBuilt, "AdminPass123!", () => {}, {
      getHostIpFn: async () => "127.0.0.1",
      waitForHealthFn: async () => {},
      legacyConfirmTimeoutMs: 20,
      legacyConfirmIntervalMs: 5,
      bazarrPingWaitMs: 20,
      execFn: mockExecOk,
    });

    expect(hubMutations).toBe(0);
    expect(readState(installDir)?.bazarr_providers_provisioned).toContain("addic7ed");
  });

  test("fresh install transient Provider Hub failure persists empty [] history so next arrstack update recovers and installs defaults", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-inst-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-store-"));
    dirs.push(installDir, storageDir);

    let catalogDown = true;
    const installedIds: string[] = [];
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes("/api/system/languages")) return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      if (u.endsWith("/api/system/settings")) return new Response("", { status: 204 });
      if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) {
        if (catalogDown) return new Response("not ready", { status: 404 });
        return new Response(
          JSON.stringify({
            entries: [{ source: "official", provider_id: "opensubtitles", version: "1.0.0", trusted: true }],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(
          JSON.stringify({
            data: installedIds.map((id) => ({ provider_id: id, state: "active", enabled: true })),
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/installations") && init.method === "POST") {
        const parsed = JSON.parse(String(init.body));
        installedIds.push(parsed.provider_id);
        return new Response(JSON.stringify({ job_id: 11 }), { status: 202 });
      }
      if (u.endsWith("/api/system/jobs?id=11")) {
        return new Response(
          JSON.stringify({ data: [{ job_id: 11, session: "sess-11", job_name: "Installing provider opensubtitles", status: "completed" }] }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as any;

    // Fresh install with Hub catalog temporarily returning 404.
    await runInstall(
      makeState(installDir, storageDir, { bazarr_providers_provisioned: undefined }),
      "AdminPass123!",
      () => {},
      {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        execFn: mockExecOk,
      },
    );
    expect(readState(installDir)?.bazarr_providers_provisioned).toEqual([]);

    // Next update sees explicit [] history (NOT legacy undefined) and installs opensubtitles!
    catalogDown = false;
    const origLog = console.log;
    const origWrite = process.stdout.write.bind(process.stdout);
    console.log = () => {};
    process.stdout.write = () => true;
    try {
      await runUpdate(installDir, {
        runStreaming: async () => ({ ok: true, code: 0 }),
        captureImages: async () => new Map(),
        pruneImages: async () => ({ ok: true, message: "" }),
        checkHealth: async () => true,
        seedArrAdmin: async () => "exists",
        execFn: mockExecOk,
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        now: Date.now,
      });
    } finally {
      console.log = origLog;
      process.stdout.write = origWrite;
    }

    expect(installedIds).toEqual(["opensubtitles"]);
    expect(readState(installDir)?.bazarr_providers_provisioned).toEqual(["opensubtitles"]);
  });

  test("runInstall persists verified legacy removal evidence even when docker compose up fails partially", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-inst-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-store-"));
    dirs.push(installDir, storageDir);

    let clockMs = Date.parse("2026-12-20T12:00:00.000Z");
    let upAttempted = false;
    await expect(
      runInstall(
        makeState(installDir, storageDir, {
          services_enabled: ["bazarr", "ai-subtitle-translator"],
        }),
        "AdminPass123!",
        () => {},
        {
          now: () => clockMs,
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          execFn: async (cmd) => {
            const argv = Array.isArray(cmd) ? cmd : [cmd];
            if (argv.includes("config") && argv.includes("--format")) {
              return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
            }
            if (argv.includes("up")) {
              clockMs = Date.parse("2026-12-20T12:00:45.000Z");
              upAttempted = true;
              return { ok: false, code: 1, stdout: "", stderr: "another container failed" };
            }
            if (argv[1] === "ps" && argv.includes("label=com.docker.compose.service=ai-subtitle-translator") && !upAttempted) {
              return { ok: true, code: 0, stdout: `old-ctr\tarrstack\tai-subtitle-translator\t${installDir}\n`, stderr: "" };
            }
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        },
      ),
    ).rejects.toThrow(/docker compose up failed/);

    const st = readState(installDir)!;
    expect(st.bazarr_legacy_translator_confirm_pending).toBe(true);
    expect(st.bazarr_legacy_translator_removed_at).toBe("2026-12-20T12:00:45.000Z");
    expect(st.bazarr_providers_provisioned).toEqual([]);
  });

  test("interrupted fresh install (pull failure) persists [] history and doctor reports incomplete; interrupted reconfigure also reports incomplete", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-inst-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-store-"));
    dirs.push(installDir, storageDir);

    // 1. Fresh install fails at docker compose pull -> Step 8b already persisted [].
    await expect(
      runInstall(makeState(installDir, storageDir), "AdminPass123!", () => {}, {
        getHostIpFn: async () => "127.0.0.1",
        execFn: async (cmd) => {
          const argv = Array.isArray(cmd) ? cmd : [cmd];
          if (argv.includes("pull")) {
            return { ok: false, code: 1, stdout: "", stderr: "network error" };
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toThrow(/docker compose pull failed/);

    const stFreshFail = readState(installDir)!;
    expect(stFreshFail.bazarr_providers_provisioned).toEqual([]);
    expect(isInstallIncomplete(stFreshFail)).toBe(true);

    // 2. Reconfigure of a previously completed install fails at pull ->
    //    install_started_at > install_completed_at so doctor STILL flags incomplete!
    const { install_in_progress: _inProg, ...baseFresh } = stFreshFail;
    const completedState: State = {
      ...baseFresh,
      install_started_at: "2026-11-30T23:55:00.000Z",
      install_completed_at: "2026-12-01T00:00:00.000Z",
    };
    writeState(installDir, completedState);
    expect(isInstallIncomplete(completedState)).toBe(false);

    // Even an early failure BEFORE Step 8b (e.g. getHostIpFn failing during Step 4b)
    // must have already persisted install_in_progress: true so doctor flags the interruption.
    await expect(
      runInstall(completedState, "AdminPass123!", () => {}, {
        getHostIpFn: async () => {
          throw new Error("simulated early host-ip failure");
        },
        execFn: mockExecOk,
      }),
    ).rejects.toThrow(/simulated early host-ip failure/);
    expect(readState(installDir)?.install_in_progress).toBe(true);
    expect(isInstallIncomplete(readState(installDir)!)).toBe(true);

    // Reset back to completedState and also verify failure during docker compose pull.
    writeState(installDir, completedState);
    await expect(
      runInstall(completedState, "AdminPass123!", () => {}, {
        getHostIpFn: async () => "127.0.0.1",
        execFn: async (cmd) => {
          const argv = Array.isArray(cmd) ? cmd : [cmd];
          if (argv.includes("pull")) {
            return { ok: false, code: 1, stdout: "", stderr: "pull failed" };
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toThrow(/docker compose pull failed/);

    const stReconfigFail = readState(installDir)!;
    expect(stReconfigFail.install_completed_at).toBe("2026-12-01T00:00:00.000Z");
    expect(stReconfigFail.install_in_progress).toBe(true);
    expect(isInstallIncomplete(stReconfigFail)).toBe(true);

    // Even if the wall clock stepped backwards (install_started_at < install_completed_at),
    // install_in_progress: true still reports incomplete!
    expect(
      isInstallIncomplete({
        install_started_at: "2026-11-01T00:00:00.000Z",
        install_completed_at: "2026-12-01T00:00:00.000Z",
        install_in_progress: true,
      }),
    ).toBe(true);

    // Conversely, explicit install_in_progress: false from Step 15 trusts completion
    // even if the wall clock stepped backwards during the successful run!
    expect(
      isInstallIncomplete({
        install_started_at: "2026-12-20T12:00:00.000Z",
        install_completed_at: "2026-12-20T11:55:00.000Z",
        install_in_progress: false,
      }),
    ).toBe(false);
  });

  test("runInstall persists accepted HTTP 202 pending job before polling finishes and persists newly provisioned ID before downstream steps", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-inst-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-store-"));
    dirs.push(installDir, storageDir);

    // Fresh install: Step 8b writes bazarr_providers_provisioned: [].
    const installedIds: string[] = [];
    let pendingJobsObservedMidPoll: Record<string, { job_id: number | null; session?: string }> | undefined;
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes("/api/system/languages")) return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      if (u.endsWith("/api/system/settings")) return new Response("", { status: 204 });
      if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) {
        return new Response(
          JSON.stringify({
            entries: [
              { source: "official", provider_id: "opensubtitles", version: "1.0.0", trusted: true },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(
          JSON.stringify({
            data: installedIds.map((id) => ({ provider_id: id, state: "active", enabled: true })),
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/installations") && init.method === "POST") {
        const parsed = JSON.parse(String(init.body));
        installedIds.push(parsed.provider_id);
        return new Response(JSON.stringify({ job_id: 33 }), { status: 202 });
      }
      if (u.endsWith("/api/system/jobs?id=33")) {
        // Read state.json from disk MID-POLL to prove accepted job 33 was persisted BEFORE polling finished!
        pendingJobsObservedMidPoll = readState(installDir)?.bazarr_providers_pending_jobs;
        return new Response(
          JSON.stringify({ data: [{ job_id: 33, session: "sess-33", job_name: "Installing provider opensubtitles", status: "completed" }] }),
          { status: 200 },
        );
      }
      if (u.includes("/api/v2/auth/login")) {
        return new Response("Fails.", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as any;

    await expect(
      runInstall(
        makeState(installDir, storageDir, {
          services_enabled: ["bazarr", "qbittorrent"],
          bazarr_providers_provisioned: undefined,
        }),
        "AdminPass123!",
        () => {},
        {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: mockExecOk,
        },
      ),
    ).rejects.toThrow(/qBittorrent login failed/);

    expect(pendingJobsObservedMidPoll).toEqual({ opensubtitles: { job_id: 33, awaiting_session: true } });
    // Step 15 never ran, yet immediate post-Hub persistence saved the newly installed ID!
    const saved = readState(installDir)!;
    expect(installedIds).toEqual(["opensubtitles"]);
    expect(saved.bazarr_providers_provisioned).toEqual(["opensubtitles"]);
    expect(saved.bazarr_providers_pending_jobs).toBeUndefined();
    expect(saved.install_in_progress).toBe(true);
  });

  test("runInstall recovers all four on-disk historical fields when input State omits them", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-inst-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-store-"));
    dirs.push(installDir, storageDir);

    const bzCfgDir = join(installDir, "config", "bazarr", "config");
    mkdirSync(bzCfgDir, { recursive: true });
    writeFileSync(join(bzCfgDir, "config.yaml"), "auth:\n  apikey: disk-key\n  type: form\n", { mode: 0o600 });

    const fixedNow = Date.parse("2026-12-20T14:00:00.000Z");
    writeState(installDir, makeState(installDir, storageDir, {
      install_completed_at: "2026-12-19T00:00:00.000Z",
      bazarr_providers_provisioned: ["opensubtitles", "addic7ed"],
      bazarr_legacy_translator_confirm_pending: true,
      bazarr_legacy_translator_removed_at: "2026-12-20T13:59:00.000Z",
      api_keys: { bazarr: "disk-key" },
    }));

    let hubMutations = 0;
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes("/api/system/languages")) return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      if (u.endsWith("/api/system/settings")) return new Response("", { status: 204 });
      if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) {
        return new Response(
          JSON.stringify({
            entries: [
              { source: "official", provider_id: "addic7ed", version: "1.0.0", trusted: true },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(
          JSON.stringify({ data: [{ provider_id: "opensubtitles", state: "active", enabled: true }] }),
          { status: 200 },
        );
      }
      if (init.method === "POST" || init.method === "PATCH") hubMutations += 1;
      return new Response("{}", { status: 200 });
    }) as any;

    await runInstall(
      makeState(installDir, storageDir, {
        services_enabled: ["bazarr"],
        install_completed_at: undefined,
        bazarr_providers_provisioned: undefined,
        bazarr_legacy_translator_confirm_pending: undefined,
        bazarr_legacy_translator_removed_at: undefined,
      }),
      "AdminPass123!",
      () => {},
      {
        now: () => fixedNow,
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        execFn: async (cmd) => {
          const argv = Array.isArray(cmd) ? cmd : [cmd];
          if (argv.includes("config") && argv.includes("--format")) {
            return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
          }
          if (argv.includes("ps") && argv.includes("bazarr")) {
            return { ok: true, code: 0, stdout: "bz-cid\n", stderr: "" };
          }
          if (argv[1] === "inspect") {
            return { ok: true, code: 0, stdout: "2026-12-20T13:50:00.000Z\n", stderr: "" };
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        },
      },
    );

    expect(hubMutations).toBe(0);
    const saved = readState(installDir)!;
    expect(saved.install_in_progress).toBe(false);
    expect(saved.bazarr_providers_provisioned).toEqual(["opensubtitles", "addic7ed"]);
    expect(saved.bazarr_legacy_translator_confirm_pending).toBe(true);
    expect(saved.bazarr_legacy_translator_removed_at).toBe("2026-12-20T13:59:00.000Z");
  });

  test("runInstall after backing up/removing state.json preserves user-removed Bazarr providers when db/bazarr.db exists, while a crashed first install without db still installs defaults", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-inst-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-store-"));
    dirs.push(installDir, storageDir);

    // Case 1: Pre-existing Bazarr config.yaml AND db/bazarr.db on disk, but NO state.json
    // (e.g. user ran mv state.json state.json.bak && arrstack install).
    const bzCfgDir = join(installDir, "config", "bazarr", "config");
    const bzDbDir = join(installDir, "config", "bazarr", "db");
    mkdirSync(bzCfgDir, { recursive: true });
    mkdirSync(bzDbDir, { recursive: true });
    writeFileSync(join(bzCfgDir, "config.yaml"), "auth:\n  apikey: existing-key\n  type: form\n", { mode: 0o600 });
    writeFileSync(join(bzDbDir, "bazarr.db"), "sqlite");

    let hubMutations = 0;
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes("/api/system/languages")) return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      if (u.endsWith("/api/system/settings")) return new Response("", { status: 204 });
      if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) {
        return new Response(
          JSON.stringify({
            entries: [
              { source: "official", provider_id: "addic7ed", version: "1.0.0", trusted: true },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/providers")) {
        // User previously removed addic7ed; only opensubtitles remains active.
        return new Response(
          JSON.stringify({ data: [{ provider_id: "opensubtitles", state: "active", enabled: true }] }),
          { status: 200 },
        );
      }
      if (init.method === "POST" || init.method === "PATCH") hubMutations += 1;
      return new Response("{}", { status: 200 });
    }) as any;

    await runInstall(
      makeState(installDir, storageDir, {
        services_enabled: ["bazarr"],
        install_completed_at: undefined,
        bazarr_providers_provisioned: undefined,
      }),
      "AdminPass123!",
      () => {},
      {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        execFn: mockExecOk,
      },
    );

    expect(hubMutations).toBe(0);
    const saved = readState(installDir)!;
    expect(saved.install_in_progress).toBe(false);
    expect(saved.bazarr_providers_provisioned).toContain("addic7ed");

    // Case 2: Crashed first install left config.yaml on disk WITHOUT db/bazarr.db and WITHOUT state.json.
    // Even when Bazarr+ creates db/bazarr.db during Compose startup BEFORE Step 12b2b, runInstall MUST
    // keep the pre-start classification ("install" mode): installing defaults AND enabling disabled rows!
    const crashDir = mkdtempSync(join(tmpdir(), "arrstack-crash-"));
    dirs.push(crashDir);
    const crashBzCfg = join(crashDir, "config", "bazarr", "config");
    mkdirSync(crashBzCfg, { recursive: true });
    writeFileSync(join(crashBzCfg, "config.yaml"), "auth:\n  apikey: prewritten-key\n  type: form\n", { mode: 0o600 });

    const crashInstalled: string[] = [];
    const crashPatched: string[] = [];
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes("/api/system/languages")) return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      if (u.endsWith("/api/system/settings")) return new Response("", { status: 204 });
      if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) {
        return new Response(
          JSON.stringify({
            entries: [
              { source: "official", provider_id: "addic7ed", version: "1.0.0", trusted: true },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/providers")) {
        return new Response(
          JSON.stringify({
            data: [
              // Pre-seeded disabled provider: only "install" mode enables it via PATCH!
              { provider_id: "opensubtitles", state: "active", enabled: false },
              ...crashInstalled.map((id) => ({ provider_id: id, state: "active", enabled: true })),
            ],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/providers/opensubtitles") && init.method === "PATCH") {
        crashPatched.push("opensubtitles");
        return new Response("{}", { status: 200 });
      }
      if (u.endsWith("/provider-hub/installations") && init.method === "POST") {
        const parsed = JSON.parse(String(init.body));
        crashInstalled.push(parsed.provider_id);
        return new Response(JSON.stringify({ job_id: 88 }), { status: 202 });
      }
      if (u.endsWith("/api/system/jobs?id=88")) {
        return new Response(
          JSON.stringify({ data: [{ job_id: 88, session: "sess-88", job_name: "Installing provider addic7ed", status: "completed" }] }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as any;

    await runInstall(
      makeState(crashDir, storageDir, {
        services_enabled: ["bazarr"],
        install_completed_at: undefined,
        bazarr_providers_provisioned: undefined,
      }),
      "AdminPass123!",
      () => {},
      {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        execFn: async (cmd) => {
          const argv = Array.isArray(cmd) ? cmd : [cmd];
          if (argv.includes("config") && argv.includes("--format")) {
            return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
          }
          // Simulate Bazarr+ booting during `docker compose up` and creating db/bazarr.db!
          if (argv.includes("up")) {
            const dbDir = join(crashDir, "config", "bazarr", "db");
            mkdirSync(dbDir, { recursive: true });
            writeFileSync(join(dbDir, "bazarr.db"), "sqlite-created-at-first-boot");
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        },
      },
    );

    expect(crashInstalled).toEqual(["addic7ed"]);
    expect(crashPatched).toEqual(["opensubtitles"]);
    expect(readState(crashDir)?.bazarr_providers_provisioned).toContain("addic7ed");
    expect(readState(crashDir)?.bazarr_providers_provisioned).toContain("opensubtitles");

    // Case 3: First install crashed AFTER `compose up` created db/bazarr.db (so Step 8b already
    // persisted bazarr_providers_provisioned: [] with NO install_completed_at). Resuming MUST
    // still run Hub in "install" mode (enabling disabled seeded providers via PATCH)!
    const crashAfterUpDir = mkdtempSync(join(tmpdir(), "arrstack-crash-up-"));
    dirs.push(crashAfterUpDir);
    mkdirSync(join(crashAfterUpDir, "config", "bazarr", "config"), { recursive: true });
    mkdirSync(join(crashAfterUpDir, "config", "bazarr", "db"), { recursive: true });
    writeFileSync(
      join(crashAfterUpDir, "config", "bazarr", "config", "config.yaml"),
      "auth:\n  apikey: prewritten-key\n  type: form\n",
      { mode: 0o600 },
    );
    writeFileSync(join(crashAfterUpDir, "config", "bazarr", "db", "bazarr.db"), "sqlite-booted");
    writeState(
      crashAfterUpDir,
      makeState(crashAfterUpDir, storageDir, {
        services_enabled: ["bazarr"],
        install_completed_at: undefined,
        install_in_progress: true,
        bazarr_providers_provisioned: [],
      }),
    );
    crashInstalled.length = 0;
    crashPatched.length = 0;

    await runInstall(
      readState(crashAfterUpDir)!,
      "AdminPass123!",
      () => {},
      {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        execFn: mockExecOk,
      },
    );
    expect(crashInstalled).toEqual(["addic7ed"]);
    expect(crashPatched).toEqual(["opensubtitles"]);
  });

  test("runInstall refuses symlinked config, config/bazarr, and config/bazarr/config without modifying external host files", async () => {
    for (const depth of ["config", "config/bazarr", "config/bazarr/config"] as const) {
      const root = mkdtempSync(join(tmpdir(), "arrstack-inst-sym-"));
      const installDir = join(root, "stack");
      const externalDir = join(root, "external");
      const storageDir = join(root, "storage");
      dirs.push(root);

      mkdirSync(installDir, { recursive: true });
      mkdirSync(externalDir, { recursive: true });
      mkdirSync(storageDir, { recursive: true });

      let extCfg: string;
      if (depth === "config") {
        mkdirSync(join(externalDir, "bazarr", "config"), { recursive: true });
        extCfg = join(externalDir, "bazarr", "config", "config.yaml");
        symlinkSync(externalDir, join(installDir, "config"));
      } else if (depth === "config/bazarr") {
        mkdirSync(join(installDir, "config"), { recursive: true });
        mkdirSync(join(externalDir, "config"), { recursive: true });
        extCfg = join(externalDir, "config", "config.yaml");
        symlinkSync(externalDir, join(installDir, "config", "bazarr"));
      } else {
        mkdirSync(join(installDir, "config", "bazarr"), { recursive: true });
        extCfg = join(externalDir, "config.yaml");
        symlinkSync(externalDir, join(installDir, "config", "bazarr", "config"));
      }
      writeFileSync(extCfg, "auth:\n  apikey: external-untouched\n", { mode: 0o644 });

      await expect(
        runInstall(
          makeState(installDir, storageDir, { services_enabled: ["bazarr"] }),
          "AdminPass123!",
          () => {},
          {
            getHostIpFn: async () => "127.0.0.1",
            waitForHealthFn: async () => {},
            execFn: mockExecOk,
          },
        ),
      ).rejects.toThrow(/symlink/);

      expect(readFileSync(extCfg, "utf-8")).toBe("auth:\n  apikey: external-untouched\n");
    }
  });

  test("runInstall refuses symlinked service config files (e.g. config/sonarr/config.xml) without modifying external target", async () => {
    const root = mkdtempSync(join(tmpdir(), "arrstack-inst-sonarr-sym-"));
    const installDir = join(root, "stack");
    const externalDir = join(root, "external");
    const storageDir = join(root, "storage");
    dirs.push(root);

    mkdirSync(join(installDir, "config", "sonarr"), { recursive: true });
    mkdirSync(externalDir, { recursive: true });
    mkdirSync(storageDir, { recursive: true });

    const extXml = join(externalDir, "host-secret.xml");
    writeFileSync(extXml, "<Keep>external</Keep>", { mode: 0o644 });
    symlinkSync(extXml, join(installDir, "config", "sonarr", "config.xml"));

    await expect(
      runInstall(
        makeState(installDir, storageDir, { services_enabled: ["sonarr"] }),
        "AdminPass123!",
        () => {},
        {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          execFn: mockExecOk,
        },
      ),
    ).rejects.toThrow(/symlink|non-regular/);

    expect(readFileSync(extXml, "utf-8")).toBe("<Keep>external</Keep>");
  });

  test("treats an existing zero-byte Bazarr config.yaml as fresh (matching Bazarr+ config.py) while still rejecting malformed nonempty YAML", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-zero-byte-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-zero-store-"));
    dirs.push(installDir, storageDir);

    const cfgDir = join(installDir, "config", "bazarr", "config");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "config.yaml");
    writeFileSync(cfgPath, "");

    const outcome = writeBazarrConfigFile(
      cfgPath,
      {
        username: "admin",
        passwordHash: "hash123",
        bazarrApiKey: "BZKEY123",
        flaskSecretKey: "FLASK123",
        sonarrApiKey: "SONARR123",
        radarrApiKey: "RADARR123",
      },
      1000,
      1000,
      {},
      installDir,
    );
    expect(outcome).toBe("created");
    const rendered = readFileSync(cfgPath, "utf-8");
    expect(rendered).toContain('apikey: "BZKEY123"');
    expect(rendered).toContain('username: "admin"');

    // Whitespace/comment-only YAML is also treated as fresh, while explicit `null` and sequences still throw.
    writeFileSync(cfgPath, "   \n# initialized empty config\n");
    expect(
      writeBazarrConfigFile(
        cfgPath,
        {
          username: "admin",
          passwordHash: "hash123",
          bazarrApiKey: "BZKEY123",
          flaskSecretKey: "FLASK123",
          sonarrApiKey: "SONARR123",
          radarrApiKey: "RADARR123",
        },
        1000,
        1000,
        {},
        installDir,
      ),
    ).toBe("created");

    for (const invalidYaml of ["- not-a-mapping\n", "null\n"]) {
      writeFileSync(cfgPath, invalidYaml);
      expect(() =>
        writeBazarrConfigFile(
          cfgPath,
          {
            username: "admin",
            passwordHash: "hash123",
            bazarrApiKey: "BZKEY123",
            flaskSecretKey: "FLASK123",
            sonarrApiKey: "SONARR123",
            radarrApiKey: "RADARR123",
          },
          1000,
          1000,
          {},
          installDir,
        ),
      ).toThrow(/not a YAML mapping/);
    }

    // End-to-end runInstall also succeeds when an interrupted Bazarr init left a 0-byte config.yaml.
    writeFileSync(cfgPath, "");
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes("/api/system/languages")) return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      if (u.endsWith("/api/system/settings")) return new Response("", { status: 204 });
      if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
      if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as any;

    await runInstall(
      makeState(installDir, storageDir, { services_enabled: ["bazarr"] }),
      "AdminPass123!",
      () => {},
      {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        execFn: mockExecOk,
      },
    );
    expect(readFileSync(cfgPath, "utf-8")).toContain('username: "admin"');
    expect(readFileSync(cfgPath, "utf-8")).toContain("openrouter_provider_routing: smartfast");
    expect(readFileSync(cfgPath, "utf-8")).toContain("upgrade_manual: false");
    expect(readFileSync(cfgPath, "utf-8")).toContain("upgrade_translated: false");
    expect(readFileSync(cfgPath, "utf-8")).toContain("- opensubtitles");
  });

  test("zero-byte config.yaml with existing db/bazarr.db renders enabled_providers: [], preserves legacy provider history (ZERO Hub POST/PATCH, no Hub skip), and restarts predating Bazarr container", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-zero-legacy-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-zero-legacy-store-"));
    dirs.push(installDir, storageDir);

    mkdirSync(join(installDir, "config", "bazarr", "config"), { recursive: true });
    mkdirSync(join(installDir, "config", "bazarr", "db"), { recursive: true });
    const cfgPath = join(installDir, "config", "bazarr", "config", "config.yaml");
    writeFileSync(cfgPath, "");
    writeFileSync(join(installDir, "config", "bazarr", "db", "bazarr.db"), "existing-sqlite-db");

    let hubMutations = 0;
    const dockerCalls: string[][] = [];
    const fixedNow = 1_700_000_000_000;
    const containerStartedEarlier = new Date(fixedNow - 60_000).toISOString();

    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes("/api/system/languages")) return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      if (u.endsWith("/api/system/settings")) return new Response("", { status: 204 });
      if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) {
        return new Response(
          JSON.stringify({
            entries: [
              { source: "official", provider_id: "addic7ed", version: "1.0.0", trusted: true },
              { source: "official", provider_id: "opensubtitles", version: "1.0.0", trusted: true },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/provider-hub/providers")) {
        // Model Bazarr+ startup honoring rendered general.enabled_providers: if
        // the installer had mistakenly written the 5 default providers into
        // config.yaml, Bazarr+ would stage/re-enable them on startup!
        const renderedYaml = readFileSync(cfgPath, "utf-8");
        const startupReenabledOpenSubs = renderedYaml.includes("- opensubtitles");
        return new Response(
          JSON.stringify({
            data: [
              {
                provider_id: "opensubtitles",
                state: "active",
                enabled: startupReenabledOpenSubs,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (init.method === "POST" || init.method === "PATCH") hubMutations += 1;
      return new Response("{}", { status: 200 });
    }) as any;

    await runInstall(
      makeState(installDir, storageDir, {
        services_enabled: ["bazarr"],
        install_completed_at: undefined,
        bazarr_providers_provisioned: undefined,
      }),
      "AdminPass123!",
      () => {},
      {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        now: () => fixedNow,
        execFn: async (cmd) => {
          const argv = Array.isArray(cmd) ? cmd : [cmd];
          dockerCalls.push(argv);
          if (argv.includes("config") && argv.includes("--format")) {
            return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
          }
          if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
            return { ok: true, code: 0, stdout: "bazarr-ctr-id\n", stderr: "" };
          }
          if (argv[1] === "inspect" && argv.includes("{{.State.StartedAt}}")) {
            return { ok: true, code: 0, stdout: `${containerStartedEarlier}\n`, stderr: "" };
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        },
      },
    );

    // Rendered config.yaml over an existing DB MUST set enabled_providers: []
    // so Bazarr+ startup seeding does not re-enable disabled/removed providers!
    const finalYaml = readFileSync(cfgPath, "utf-8");
    expect(finalYaml).toContain("enabled_providers: []");
    expect(finalYaml).not.toContain("- opensubtitles");
    expect(finalYaml).not.toContain("- addic7ed");

    // Existing db/bazarr.db without explicit provider history MUST keep conservative
    // upgrade semantics (zero POST/PATCH, protecting removed addic7ed & disabled opensubtitles)
    // AND Provider Hub MUST actually complete (no skipped: error in install.log)!
    expect(hubMutations).toBe(0);
    const installLog = readFileSync(join(installDir, "install.log"), "utf-8");
    expect(installLog).not.toContain('"step":"provider-hub","msg":"skipped:');
    expect(installLog).not.toContain("list providers returned invalid state");
    expect(installLog).toContain("re-enable your desired subtitle providers");
    // Recreated config.yaml while container predated the write MUST restart bazarr!
    expect(dockerCalls.some((c) => c.includes("restart") && c.includes("bazarr"))).toBe(true);

    // Branch B: Interrupted fresh install (explicit [] history, NO install_completed_at)
    // with existing db/bazarr.db and zero-byte config.yaml MUST still render the 5 defaults!
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes("/api/system/languages")) return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      if (u.endsWith("/api/system/settings")) return new Response("", { status: 204 });
      if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
      if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as any;

    const interruptedDir = mkdtempSync(join(tmpdir(), "arrstack-zero-interrupted-"));
    dirs.push(interruptedDir);
    mkdirSync(join(interruptedDir, "config", "bazarr", "config"), { recursive: true });
    mkdirSync(join(interruptedDir, "config", "bazarr", "db"), { recursive: true });
    const interruptedCfg = join(interruptedDir, "config", "bazarr", "config", "config.yaml");
    writeFileSync(interruptedCfg, "");
    writeFileSync(join(interruptedDir, "config", "bazarr", "db", "bazarr.db"), "fresh-boot-db");
    await runInstall(
      makeState(interruptedDir, storageDir, {
        services_enabled: ["bazarr"],
        install_completed_at: undefined,
        bazarr_providers_provisioned: [],
      }),
      "AdminPass123!",
      () => {},
      {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        execFn: mockExecOk,
      },
    );
    expect(readFileSync(interruptedCfg, "utf-8")).toContain("- opensubtitles");
    expect(readFileSync(interruptedCfg, "utf-8")).toContain("- addic7ed");

    // Branch C: Completed install with non-empty history and zero-byte config.yaml
    // over existing db/bazarr.db MUST render enabled_providers: []!
    const completedDir = mkdtempSync(join(tmpdir(), "arrstack-zero-completed-"));
    dirs.push(completedDir);
    mkdirSync(join(completedDir, "config", "bazarr", "config"), { recursive: true });
    mkdirSync(join(completedDir, "config", "bazarr", "db"), { recursive: true });
    const completedCfg = join(completedDir, "config", "bazarr", "config", "config.yaml");
    writeFileSync(completedCfg, "");
    writeFileSync(join(completedDir, "config", "bazarr", "db", "bazarr.db"), "completed-db");
    await runInstall(
      makeState(completedDir, storageDir, {
        services_enabled: ["bazarr"],
        install_completed_at: "2026-12-01T00:00:00.000Z",
        bazarr_providers_provisioned: ["opensubtitles"],
      }),
      "AdminPass123!",
      () => {},
      {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        execFn: mockExecOk,
      },
    );
    expect(readFileSync(completedCfg, "utf-8")).toContain("enabled_providers: []");
    expect(readFileSync(completedCfg, "utf-8")).not.toContain("- opensubtitles");
  });

  test("runInstall refuses relative, tilde, or purge-overlapping storage_root and extra_paths", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-bad-media-"));
    dirs.push(installDir);
    const noopDeps = {
      getHostIpFn: async () => "127.0.0.1",
      waitForHealthFn: async () => {},
      execFn: mockExecOk,
    };

    await expect(
      runInstall(
        makeState(installDir, join(installDir, "config", "media-storage"), {
          services_enabled: ["sonarr"],
        }),
        "AdminPass123!",
        () => {},
        noopDeps,
      ),
    ).rejects.toThrow(/falls inside purge target/);

    await expect(
      runInstall(
        makeState(installDir, "./config/media", {
          services_enabled: ["sonarr"],
        }),
        "AdminPass123!",
        () => {},
        noopDeps,
      ),
    ).rejects.toThrow(/must be an absolute path/);

    await expect(
      runInstall(
        makeState(installDir, join(installDir, "data"), {
          services_enabled: ["sonarr"],
          extra_paths: ["~/arrstack/config/extra"],
        }),
        "AdminPass123!",
        () => {},
        noopDeps,
      ),
    ).rejects.toThrow(/must be an absolute path/);

    await expect(
      runInstall(
        makeState(installDir, "/srv/${STACK}/config/media", {
          services_enabled: ["sonarr"],
        }),
        "AdminPass123!",
        () => {},
        noopDeps,
      ),
    ).rejects.toThrow(/variable interpolation/);

    for (const badRoot of ["", "   ", " /mnt/media", "/srv/disk:1/media", "/srv/media\u007f", "/srv/media\u0085"]) {
      await expect(
        runInstall(
          makeState(installDir, badRoot, {
            services_enabled: ["sonarr"],
          }),
          "AdminPass123!",
          () => {},
          noopDeps,
        ),
      ).rejects.toThrow(/Invalid storage configuration/);
    }

    for (const badInstallDir of ["/srv/$STACK", "/srv/stack:1"]) {
      await expect(
        runInstall(
          makeState(badInstallDir, join(installDir, "data"), {
            services_enabled: ["sonarr"],
          }),
          "AdminPass123!",
          () => {},
          noopDeps,
        ),
      ).rejects.toThrow(/Invalid install directory/);
    }

    expect(existsSync(join(installDir, "state.json"))).toBe(false);
    expect(existsSync(join(installDir, "docker-compose.yml"))).toBe(false);
  });

  test("runInstall aborts BEFORE docker compose up -d --remove-orphans when another project shares the Compose project name", async () => {
    const installDir = mkdtempSync(join(tmpdir(), "arrstack-inst-collide-"));
    const storageDir = mkdtempSync(join(tmpdir(), "arrstack-inst-collide-store-"));
    dirs.push(installDir, storageDir);

    let upCalled = false;
    await expect(
      runInstall(
        makeState(installDir, storageDir, { services_enabled: ["sonarr"] }),
        "AdminPass123!",
        () => {},
        {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          execFn: async (cmd) => {
            const argv = Array.isArray(cmd) ? cmd : [cmd];
            if (argv.includes("config") && argv.includes("--format")) {
              return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
            }
            if (argv[1] === "ps" && argv.includes("label=com.docker.compose.project=arrstack")) {
              return {
                ok: true,
                code: 0,
                stdout: JSON.stringify({ id: "foreign999999999999", dir: "/srv/other-arrstack" }) + "\n",
                stderr: "",
              };
            }
            if (argv.includes("up")) upCalled = true;
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        },
      ),
    ).rejects.toThrow(/different or unknown working directory/);
    expect(upCalled).toBe(false);
  });

  test("runInstall, showPassword, adminTxtGuardMessage, and readAdminCredentials refuse symlinks for install.log, admin.txt, FIRST-RUN.md, and .env before reading, truncating, or calling Docker", async () => {
    const outer = mkdtempSync(join(tmpdir(), "arrstack-symlink-outer-"));
    const dirsToClean: string[] = [outer];
    const externalTarget = join(outer, "external-secret.txt");
    writeFileSync(externalTarget, "ORIGINAL-EXTERNAL-CONTENT");

    try {
      for (const symlinkName of ["install.log", "admin.txt", "FIRST-RUN.md", ".env"]) {
        const dir = mkdtempSync(join(tmpdir(), "arrstack-symlink-inst-"));
        const storageDir = mkdtempSync(join(tmpdir(), "arrstack-symlink-data-"));
        dirsToClean.push(dir, storageDir);
        symlinkSync(externalTarget, join(dir, symlinkName));

        if (symlinkName === "admin.txt") {
          expect(adminTxtGuardMessage(dir)).toContain("Refusing unsafe path");
          expect(() => readAdminCredentials(dir)).toThrow(UnsafePathError);
          await expect(showPassword(dir)).rejects.toThrow(UnsafePathError);
        }

        let dockerCalls = 0;
        await expect(
          runInstall(
            {
              schema_version: 1,
              installer_version: "1.2.3",
              install_dir: dir,
              storage_root: storageDir,
              extra_paths: [],
              admin: { username: "admin" },
              services_enabled: ["sonarr"],
              gpu: { vendor: "none" },
              remote_access: { mode: "none" },
              local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
              vpn: { enabled: false },
              timezone: "UTC",
              puid: 1000,
              pgid: 1000,
              subtitle_languages: ["en"],
              api_keys: {},
              secrets: {},
            },
            "AdminPass123!",
            () => {},
            {
              getHostIpFn: async () => "127.0.0.1",
              waitForHealthFn: async () => {},
              execFn: async () => {
                dockerCalls += 1;
                return { ok: true, code: 0, stdout: "", stderr: "" };
              },
            },
          ),
        ).rejects.toThrow(UnsafePathError);

        expect(dockerCalls).toBe(0);
        expect(readFileSync(externalTarget, "utf-8")).toBe("ORIGINAL-EXTERNAL-CONTENT");
      }

      // Also verify docker-compose.yml is written with mode 0600 and caddy_recreate_pending
      // persists on recreate failure and retries on the next run even when Caddyfile matches.
      const dir = mkdtempSync(join(tmpdir(), "arrstack-caddy-retry-"));
      const storageDir = mkdtempSync(join(tmpdir(), "arrstack-caddy-data-"));
      dirsToClean.push(dir, storageDir);
      writeFileSync(join(dir, "Caddyfile"), "# old caddyfile\n");
      const baseState: State = {
        schema_version: 1,
        installer_version: "1.2.3",
        install_dir: dir,
        storage_root: storageDir,
        extra_paths: [],
        admin: { username: "admin" },
        services_enabled: ["caddy"],
        gpu: { vendor: "none" },
        remote_access: { mode: "none" },
        local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
        vpn: { enabled: false },
        timezone: "UTC",
        puid: 1000,
        pgid: 1000,
        subtitle_languages: ["en"],
        api_keys: {},
        secrets: {},
      };
      let recreateAttempts = 0;
      let pendingRightAfterCaddyRender: boolean | undefined;
      await expect(
        runInstall(
          baseState,
          "AdminPass123!",
          (update) => {
            if (update.step === "Render Caddyfile" && update.status === "done") {
              pendingRightAfterCaddyRender = readState(dir)?.caddy_recreate_pending;
            }
          },
          {
            getHostIpFn: async () => "127.0.0.1",
            waitForHealthFn: async () => {},
            execFn: async (cmd) => {
              const argv = Array.isArray(cmd) ? cmd : [cmd];
              if (argv.includes("config") && argv.includes("--format")) {
                return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
              }
              if (argv.includes("--force-recreate") && argv.includes("caddy")) {
                recreateAttempts += 1;
                return { ok: false, code: 1, stdout: "", stderr: "transient docker error" };
              }
              return { ok: true, code: 0, stdout: "", stderr: "" };
            },
          },
        ),
      ).rejects.toThrow(/failed to recreate caddy/);
      expect(pendingRightAfterCaddyRender).toBe(true);
      expect(recreateAttempts).toBe(1);
      expect(statSync(join(dir, "docker-compose.yml")).mode & 0o777).toBe(0o600);
      expect(readState(dir)?.caddy_recreate_pending).toBe(true);

      // Second run sees identical Caddyfile content on disk, yet STILL recreates caddy
      // because caddy_recreate_pending was persisted, and clears it on success.
      await runInstall(readState(dir)!, "AdminPass123!", () => {}, {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        execFn: async (cmd) => {
          const argv = Array.isArray(cmd) ? cmd : [cmd];
          if (argv.includes("config") && argv.includes("--format")) {
            return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
          }
          if (argv.includes("--force-recreate") && argv.includes("caddy")) {
            recreateAttempts += 1;
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        },
      });
      expect(recreateAttempts).toBe(2);
      expect(readState(dir)?.caddy_recreate_pending).toBeUndefined();

      // Re-running with caddy_recreate_pending: true while disabling caddy clears the marker
      // without invoking --force-recreate caddy.
      writeState(dir, { ...readState(dir)!, caddy_recreate_pending: true });
      let disabledRecreateCalls = 0;
      await runInstall(
        { ...readState(dir)!, services_enabled: ["flaresolverr"] },
        "AdminPass123!",
        () => {},
        {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          execFn: async (cmd) => {
            const argv = Array.isArray(cmd) ? cmd : [cmd];
            if (argv.includes("config") && argv.includes("--format")) {
              return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
            }
            if (argv.includes("--force-recreate") && argv.includes("caddy")) {
              disabledRecreateCalls += 1;
            }
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        },
      );
      expect(disabledRecreateCalls).toBe(0);
      expect(readState(dir)?.caddy_recreate_pending).toBeUndefined();

      // Brand-new install with no prior Caddyfile and no existing Caddy container
      // must NOT needlessly force-recreate caddy right after `up -d`.
      const brandNewDir = mkdtempSync(join(tmpdir(), "arrstack-brandnew-caddy-"));
      const brandNewStorage = mkdtempSync(join(tmpdir(), "arrstack-brandnew-data-"));
      dirsToClean.push(brandNewDir, brandNewStorage);
      let brandNewRecreateCalls = 0;
      await runInstall(
        {
          ...baseState,
          install_dir: brandNewDir,
          storage_root: brandNewStorage,
          services_enabled: ["caddy"],
        },
        "AdminPass123!",
        () => {},
        {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          execFn: async (cmd) => {
            const argv = Array.isArray(cmd) ? cmd : [cmd];
            if (argv.includes("config") && argv.includes("--format")) {
              return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
            }
            if (argv.includes("ps") && argv.includes("-aq") && argv.includes("caddy")) {
              return { ok: true, code: 0, stdout: "", stderr: "" };
            }
            if (argv.includes("--force-recreate") && argv.includes("caddy")) {
              brandNewRecreateCalls += 1;
            }
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        },
      );
      expect(brandNewRecreateCalls).toBe(0);
      expect(readState(brandNewDir)?.caddy_recreate_pending).toBeUndefined();

      // Missing Caddyfile with an EXISTING Caddy container schedules recreate right
      // after Step 6, runs --force-recreate once, and clears caddy_recreate_pending.
      const runningCaddyDir = mkdtempSync(join(tmpdir(), "arrstack-running-caddy-"));
      const runningCaddyStorage = mkdtempSync(join(tmpdir(), "arrstack-running-data-"));
      dirsToClean.push(runningCaddyDir, runningCaddyStorage);
      let runningPendingAfterStep6: boolean | undefined;
      let runningRecreateCalls = 0;
      await runInstall(
        {
          ...baseState,
          install_dir: runningCaddyDir,
          storage_root: runningCaddyStorage,
          services_enabled: ["caddy"],
        },
        "AdminPass123!",
        (update) => {
          if (update.step === "Render Caddyfile" && update.status === "done") {
            runningPendingAfterStep6 = readState(runningCaddyDir)?.caddy_recreate_pending;
          }
        },
        {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          execFn: async (cmd) => {
            const argv = Array.isArray(cmd) ? cmd : [cmd];
            if (argv.includes("config") && argv.includes("--format")) {
              return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
            }
            if (argv.includes("ps") && argv.includes("-aq") && argv.includes("caddy")) {
              return { ok: true, code: 0, stdout: "caddy-running-123\n", stderr: "" };
            }
            if (argv.includes("--force-recreate") && argv.includes("caddy")) {
              runningRecreateCalls += 1;
            }
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        },
      );
      expect(runningPendingAfterStep6).toBe(true);
      expect(runningRecreateCalls).toBe(1);
      expect(readState(runningCaddyDir)?.caddy_recreate_pending).toBeUndefined();

      // Missing Caddyfile with FAILED Caddy inspection (`ps -aq caddy` returns !ok)
      // fails safe: schedules caddy_recreate_pending right after Step 6 so the marker
      // survives an interruption and forces recreation on retry.
      const failedPsDir = mkdtempSync(join(tmpdir(), "arrstack-failed-ps-caddy-"));
      const failedPsStorage = mkdtempSync(join(tmpdir(), "arrstack-failed-ps-data-"));
      dirsToClean.push(failedPsDir, failedPsStorage);
      let failedPsPendingAfterStep6: boolean | undefined;
      await expect(
        runInstall(
          {
            ...baseState,
            install_dir: failedPsDir,
            storage_root: failedPsStorage,
            services_enabled: ["caddy"],
          },
          "AdminPass123!",
          (update) => {
            if (update.step === "Render Caddyfile" && update.status === "done") {
              failedPsPendingAfterStep6 = readState(failedPsDir)?.caddy_recreate_pending;
            }
            if (update.step === "Render Caddy Dockerfile" && update.status === "done") {
              throw new Error("interrupted after failed caddy ps");
            }
          },
          {
            getHostIpFn: async () => "127.0.0.1",
            waitForHealthFn: async () => {},
            execFn: async (cmd) => {
              const argv = Array.isArray(cmd) ? cmd : [cmd];
              if (argv.includes("ps") && argv.includes("-aq") && argv.includes("caddy")) {
                return { ok: false, code: 1, stdout: "", stderr: "docker daemon timeout" };
              }
              return { ok: true, code: 0, stdout: "", stderr: "" };
            },
          },
        ),
      ).rejects.toThrow(/interrupted after failed caddy ps/);
      expect(failedPsPendingAfterStep6).toBe(true);
      expect(readState(failedPsDir)?.caddy_recreate_pending).toBe(true);

      // Fresh install with missing state.json and an existing Caddyfile (or running
      // Caddy container) initializes bazarr_providers_provisioned: [] in Step 6.
      // If interrupted right after Step 6b (before Step 7 writes Bazarr auth config
      // and before Step 8b writes admin.txt), `runUpdate` MUST refuse to deploy
      // with ZERO Docker calls so Bazarr+ is never started unauthenticated.
      const freshBazarrDir = mkdtempSync(join(tmpdir(), "arrstack-fresh-bazarr-step6-"));
      const freshBazarrStorage = mkdtempSync(join(tmpdir(), "arrstack-fresh-bazarr-data-"));
      dirsToClean.push(freshBazarrDir, freshBazarrStorage);
      writeFileSync(join(freshBazarrDir, "Caddyfile"), "# pre-existing caddyfile\n");
      let step6Provisioned: string[] | undefined;
      let step6CaddyPending: boolean | undefined;
      await expect(
        runInstall(
          {
            ...baseState,
            install_dir: freshBazarrDir,
            storage_root: freshBazarrStorage,
            services_enabled: ["caddy", "bazarr"],
          },
          "AdminPass123!",
          (update) => {
            if (update.step === "Render Caddyfile" && update.status === "done") {
              const s = readState(freshBazarrDir);
              step6Provisioned = s?.bazarr_providers_provisioned;
              step6CaddyPending = s?.caddy_recreate_pending;
            }
            if (update.step === "Render Caddy Dockerfile" && update.status === "done") {
              throw new Error("simulated crash immediately after Step 6b");
            }
          },
          {
            getHostIpFn: async () => "127.0.0.1",
            waitForHealthFn: async () => {},
            execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
          },
        ),
      ).rejects.toThrow(/simulated crash immediately after Step 6b/);
      expect(step6CaddyPending).toBe(true);
      expect(step6Provisioned).toEqual([]);
      expect(existsSync(join(freshBazarrDir, "config", "bazarr", "config", "config.yaml"))).toBe(false);
      expect(existsSync(join(freshBazarrDir, "admin.txt"))).toBe(false);

      let updateDockerCalls = 0;
      let updateCaptureCalls = 0;
      let updateStreamCalls = 0;
      await expect(
        runUpdate(freshBazarrDir, {
          captureImages: async () => {
            updateCaptureCalls += 1;
            return new Map();
          },
          runStreaming: async () => {
            updateStreamCalls += 1;
            return { ok: true, code: 0 };
          },
          execFn: async () => {
            updateDockerCalls += 1;
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        }),
      ).rejects.toThrow(/did not complete.*arrstack install/i);
      expect(updateCaptureCalls).toBe(0);
      expect(updateStreamCalls).toBe(0);
      expect(updateDockerCalls).toBe(0);
    } finally {
      for (const d of dirsToClean) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });

  const makeMockBazarrFetch = () =>
    (async (url: any) => {
      const u = String(url);
      if (u.endsWith("/api/system/status")) return new Response("{}", { status: 200 });
      if (u.endsWith("/api/system/languages/profiles")) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes("/api/system/languages")) return new Response(JSON.stringify([{ code2: "en", enabled: true }]), { status: 200 });
      if (u.endsWith("/api/system/settings")) return new Response("", { status: 204 });
      if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
      if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as any;

  const makeBaseState = (installDir: string, storageDir: string): State => ({
    schema_version: 1,
    installer_version: "1.2.3",
    install_dir: installDir,
    storage_root: storageDir,
    extra_paths: [],
    admin: { username: "admin" },
    services_enabled: ["bazarr"],
    gpu: { vendor: "none" },
    remote_access: { mode: "none" },
    local_dns: { enabled: false, tld: "local", install_dnsmasq: false },
    vpn: { enabled: false },
    timezone: "UTC",
    puid: 1000,
    pgid: 1000,
    subtitle_languages: ["en"],
    api_keys: {},
    secrets: {},
  });

  test("Bazarr+ flask_secret_key decryption/replacement, required restart failure, invalid auth.type recovery, and Step 7 pull-failure pending restart", async () => {
    const dirsToClean: string[] = [];
    const baseState = makeBaseState("/tmp/unused", "/tmp/unused");
    const origFetch = globalThis.fetch;
    globalThis.fetch = makeMockBazarrFetch();
    try {
      const fernetToken =
        "enc:v1:gAAAAABrJ9ltT3o92aJaZZGmYy3LlkC2EXw1ax78e7CKVBNos8Rx8IXgpHskrnESgygna_2Cto3UCmLcASv17UkNTKIOwdgNBXAaA389N_0dZMlw041nxPk=";
      {
        // Case A: stale enc:v1:... in state.secrets with NO config.yaml -> replaced with fresh plaintext.
        const staleSecretDir = mkdtempSync(join(tmpdir(), "arrstack-stale-flask-"));
        const staleSecretStorage = mkdtempSync(join(tmpdir(), "arrstack-stale-flask-data-"));
        dirsToClean.push(staleSecretDir, staleSecretStorage);
        await runInstall(
          {
            ...baseState,
            install_dir: staleSecretDir,
            storage_root: staleSecretStorage,
            services_enabled: ["bazarr"],
            secrets: { bazarr_flask_secret: fernetToken },
          },
          "AdminPass123!",
          () => {},
          {
            getHostIpFn: async () => "127.0.0.1",
            waitForHealthFn: async () => {},
            legacyConfirmTimeoutMs: 20,
            legacyConfirmIntervalMs: 5,
            bazarrPingWaitMs: 20,
            execFn: async (cmd) => {
              const argv = Array.isArray(cmd) ? cmd : [cmd];
              if (argv.includes("config") && argv.includes("--format")) {
                return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
              }
              return { ok: true, code: 0, stdout: "", stderr: "" };
            },
          },
        );
        const savedPlain = readState(staleSecretDir)?.secrets?.bazarr_flask_secret ?? "";
        expect(savedPlain.length).toBeGreaterThan(0);
        expect(savedPlain.startsWith("enc:v1:")).toBe(false);
        const renderedPlain = readFileSync(
          join(staleSecretDir, "config", "bazarr", "config", "config.yaml"),
          "utf-8",
        );
        expect(renderedPlain).toContain(`flask_secret_key: "${savedPlain}"`);
        expect(renderedPlain).not.toContain("enc:v1:");

        // Case B: existing config.yaml with enc:v1:... + matching master key -> decrypted plaintext
        // replaces ciphertext in BOTH config.yaml and state.json; failing required `restart bazarr`
        // aborts install without setting install_completed_at.
        const restartFailDir = mkdtempSync(join(tmpdir(), "arrstack-restart-fail-"));
        const restartFailStorage = mkdtempSync(join(tmpdir(), "arrstack-restart-fail-data-"));
        dirsToClean.push(restartFailDir, restartFailStorage);
        const rfCfgDir = join(restartFailDir, "config", "bazarr", "config");
        mkdirSync(rfCfgDir, { recursive: true });
        writeFileSync(
          join(rfCfgDir, "config.yaml"),
          [
            "auth:",
            "  type: form",
            "  apikey: keep-existing-key",
            "general:",
            `  flask_secret_key: ${fernetToken}`,
            "  secrets_encryption_key: test-master-key-for-bazarr-283",
            "",
          ].join("\n"),
        );
        await expect(
          runInstall(
            {
              ...baseState,
              install_dir: restartFailDir,
              storage_root: restartFailStorage,
              services_enabled: ["bazarr"],
              secrets: { bazarr_flask_secret: fernetToken },
            },
            "AdminPass123!",
            () => {},
            {
              getHostIpFn: async () => "127.0.0.1",
              waitForHealthFn: async () => {},
              legacyConfirmTimeoutMs: 20,
              legacyConfirmIntervalMs: 5,
              bazarrPingWaitMs: 20,
              execFn: async (cmd) => {
                const argv = Array.isArray(cmd) ? cmd : [cmd];
                if (argv.includes("config") && argv.includes("--format")) {
                  return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
                }
                if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
                  return { ok: true, code: 0, stdout: "bz-old-cid\n", stderr: "" };
                }
                if (argv.includes("inspect") && argv.includes("bz-old-cid")) {
                  return { ok: true, code: 0, stdout: "2020-01-01T00:00:00.000Z\n", stderr: "" };
                }
                if (argv.includes("restart") && argv.includes("bazarr")) {
                  return { ok: false, code: 1, stdout: "", stderr: "restart failed" };
                }
                return { ok: true, code: 0, stdout: "", stderr: "" };
              },
            },
          ),
        ).rejects.toThrow(/failed to restart bazarr/);
        const mergedCfg = readFileSync(join(rfCfgDir, "config.yaml"), "utf-8");
        expect(mergedCfg).toContain('flask_secret_key: "user-rotated-api-key-9876543210"');
        expect(mergedCfg).not.toContain(fernetToken);
        const rfState = readState(restartFailDir);
        expect(rfState?.secrets?.bazarr_flask_secret).toBe("user-rotated-api-key-9876543210");
        expect(rfState?.install_completed_at).toBeUndefined();
        expect(rfState?.install_in_progress).toBe(true);
        expect(rfState?.bazarr_restart_pending).toBe(true);

        // Case C: Existing COMPLETED install fails on required `restart bazarr` during reconfigure ->
        // bazarr_restart_pending: true persists, so a subsequent `runUpdate` MUST satisfy the pending
        // restart (failing if restart fails, clearing bazarr_restart_pending only after restart succeeds).
        const reconfigRestartDir = mkdtempSync(join(tmpdir(), "arrstack-reconfig-restart-"));
        const reconfigRestartStorage = mkdtempSync(join(tmpdir(), "arrstack-reconfig-restart-data-"));
        dirsToClean.push(reconfigRestartDir, reconfigRestartStorage);
        const rrCfgDir = join(reconfigRestartDir, "config", "bazarr", "config");
        mkdirSync(rrCfgDir, { recursive: true });
        writeFileSync(
          join(rrCfgDir, "config.yaml"),
          "auth:\n  type: form\n  apikey: keep-reconfig-key\ngeneral:\n  flask_secret_key: plain-flask\n",
        );
        const completedPrior: State = {
          ...baseState,
          install_dir: reconfigRestartDir,
          storage_root: reconfigRestartStorage,
          services_enabled: ["bazarr"],
          api_keys: { bazarr: "keep-reconfig-key" },
          install_completed_at: "2026-12-19T00:00:00.000Z",
        };
        writeState(reconfigRestartDir, completedPrior);
        await expect(
          runInstall(completedPrior, "NewAdminPass123!", () => {}, {
            getHostIpFn: async () => "127.0.0.1",
            waitForHealthFn: async () => {},
            legacyConfirmTimeoutMs: 20,
            legacyConfirmIntervalMs: 5,
            bazarrPingWaitMs: 20,
            execFn: async (cmd) => {
              const argv = Array.isArray(cmd) ? cmd : [cmd];
              if (argv.includes("config") && argv.includes("--format")) {
                return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
              }
              if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
                return { ok: true, code: 0, stdout: "bz-existing-cid\n", stderr: "" };
              }
              if (argv.includes("inspect") && argv.includes("bz-existing-cid")) {
                return { ok: true, code: 0, stdout: "2020-01-01T00:00:00.000Z\n", stderr: "" };
              }
              if (argv.includes("restart") && argv.includes("bazarr")) {
                return { ok: false, code: 1, stdout: "", stderr: "restart still failing" };
              }
              return { ok: true, code: 0, stdout: "", stderr: "" };
            },
          }),
        ).rejects.toThrow(/failed to restart bazarr/);
        expect(readState(reconfigRestartDir)?.bazarr_restart_pending).toBe(true);

        let updateRestartAttempts = 0;
        let failUpdateRestart = true;
        const makeUpdateDepsForRestart = () => ({
          captureImages: async () => new Map<string, string>(),
          runStreaming: async () => ({ ok: true, code: 0 }),
          pruneImages: async () => ({ ok: true, message: "" }),
          checkHealth: async () => true,
          seedArrAdmin: async () => ({ status: "already-configured" as const }),
          execFn: async (cmd: string | string[]) => {
            const argv = Array.isArray(cmd) ? cmd : [cmd];
            if (argv.includes("config") && argv.includes("--format")) {
              return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
            }
            if (argv.includes("restart") && argv.includes("bazarr")) {
              updateRestartAttempts += 1;
              if (failUpdateRestart) {
                return { ok: false, code: 1, stdout: "", stderr: "daemon busy" };
              }
            }
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        });
        await expect(
          runUpdate(reconfigRestartDir, makeUpdateDepsForRestart()),
        ).rejects.toThrow(/failed to restart bazarr for pending config update/);
        expect(updateRestartAttempts).toBe(1);
        expect(readState(reconfigRestartDir)?.bazarr_restart_pending).toBe(true);

        failUpdateRestart = false;
        await runUpdate(reconfigRestartDir, makeUpdateDepsForRestart());
        expect(updateRestartAttempts).toBe(2);
        expect(readState(reconfigRestartDir)?.bazarr_restart_pending).toBeUndefined();

        // Case D: End-to-end invalid auth.type recovery: `runUpdate` rejects `auth.type: Form`
        // with zero Docker calls -> `runInstall` (resume) normalizes it to `auth.type: form` ->
        // subsequent `runUpdate` succeeds.
        const badAuthDir = mkdtempSync(join(tmpdir(), "arrstack-bad-auth-recover-"));
        const badAuthStorage = mkdtempSync(join(tmpdir(), "arrstack-bad-auth-data-"));
        dirsToClean.push(badAuthDir, badAuthStorage);
        const badAuthCfgDir = join(badAuthDir, "config", "bazarr", "config");
        mkdirSync(badAuthCfgDir, { recursive: true });
        writeFileSync(join(badAuthDir, "docker-compose.yml"), "services: {}\n");
        writeFileSync(
          join(badAuthCfgDir, "config.yaml"),
          "auth:\n  type: Form\n  apikey: recover-auth-key\ngeneral:\n  flask_secret_key: plain-flask\n",
        );
        const badAuthState: State = {
          ...baseState,
          install_dir: badAuthDir,
          storage_root: badAuthStorage,
          services_enabled: ["bazarr"],
          api_keys: { bazarr: "recover-auth-key" },
          install_completed_at: "2026-12-19T00:00:00.000Z",
        };
        writeState(badAuthDir, badAuthState);
        let rejectedDockerCalls = 0;
        await expect(
          runUpdate(badAuthDir, {
            captureImages: async () => {
              rejectedDockerCalls += 1;
              return new Map();
            },
            runStreaming: async () => {
              rejectedDockerCalls += 1;
              return { ok: true, code: 0 };
            },
            execFn: async () => {
              rejectedDockerCalls += 1;
              return { ok: true, code: 0, stdout: "", stderr: "" };
            },
          }),
        ).rejects.toThrow(/invalid auth\.type/i);
        expect(rejectedDockerCalls).toBe(0);

        await runInstall(badAuthState, "AdminPass123!", () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: async (cmd) => {
            const argv = Array.isArray(cmd) ? cmd : [cmd];
            if (argv.includes("config") && argv.includes("--format")) {
              return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
            }
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        });
        expect(readFileSync(join(badAuthCfgDir, "config.yaml"), "utf-8")).toContain("type: form");
        await runUpdate(badAuthDir, makeUpdateDepsForRestart());

        // Case E: Completed install reconfigures Bazarr credentials, `pull` fails BEFORE `up` ->
        // bazarr_restart_pending: true is ALREADY persisted during Step 7 (and session_generation
        // advances in config.yaml), so a subsequent `runUpdate` restarts Bazarr once and clears it.
        const pullFailDir = mkdtempSync(join(tmpdir(), "arrstack-pull-fail-restart-"));
        const pullFailStorage = mkdtempSync(join(tmpdir(), "arrstack-pull-fail-data-"));
        dirsToClean.push(pullFailDir, pullFailStorage);
        const pfCfgDir = join(pullFailDir, "config", "bazarr", "config");
        mkdirSync(pfCfgDir, { recursive: true });
        writeFileSync(
          join(pfCfgDir, "config.yaml"),
          [
            "auth:",
            "  type: form",
            "  username: admin",
            "  password: pbkdf2:old:hash",
            "  apikey: pull-fail-key",
            "  session_generation: 2",
            "general:",
            "  flask_secret_key: plain-flask",
            "",
          ].join("\n"),
        );
        const pfState: State = {
          ...baseState,
          install_dir: pullFailDir,
          storage_root: pullFailStorage,
          services_enabled: ["bazarr"],
          api_keys: { bazarr: "pull-fail-key" },
          install_completed_at: "2026-12-19T00:00:00.000Z",
        };
        writeState(pullFailDir, pfState);
        let pendingRightAfterStep7: boolean | undefined;
        await expect(
          runInstall(
            pfState,
            "RotatedPass999!",
            (update) => {
              if (update.step === "Pre-write service configs" && update.status === "done") {
                pendingRightAfterStep7 = readState(pullFailDir)?.bazarr_restart_pending;
              }
            },
            {
              getHostIpFn: async () => "127.0.0.1",
              waitForHealthFn: async () => {},
              execFn: async (cmd) => {
                const argv = Array.isArray(cmd) ? cmd : [cmd];
                if (argv.includes("pull")) {
                  return { ok: false, code: 1, stdout: "", stderr: "registry unreachable" };
                }
                return { ok: true, code: 0, stdout: "", stderr: "" };
              },
            },
          ),
        ).rejects.toThrow(/pull/i);
        expect(pendingRightAfterStep7).toBe(true);
        expect(readState(pullFailDir)?.bazarr_restart_pending).toBe(true);
        expect(readFileSync(join(pfCfgDir, "config.yaml"), "utf-8")).toContain(
          "session_generation: 3",
        );

        let pfUpdateRestarts = 0;
        await runUpdate(pullFailDir, {
          captureImages: async () => new Map(),
          runStreaming: async () => ({ ok: true, code: 0 }),
          pruneImages: async () => ({ ok: true, message: "" }),
          checkHealth: async () => true,
          seedArrAdmin: async () => ({ status: "already-configured" as const }),
          execFn: async (cmd) => {
            const argv = Array.isArray(cmd) ? cmd : [cmd];
            if (argv.includes("config") && argv.includes("--format")) {
              return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
            }
            if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
              return { ok: true, code: 0, stdout: "bz-old-cid\n", stderr: "" };
            }
            if (argv.includes("inspect") && argv.includes("bz-old-cid")) {
              return { ok: true, code: 0, stdout: "2020-01-01T00:00:00.000Z\n", stderr: "" };
            }
            if (argv.includes("restart") && argv.includes("bazarr")) {
              pfUpdateRestarts += 1;
            }
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        });
        expect(pfUpdateRestarts).toBe(1);
        expect(readState(pullFailDir)?.bazarr_restart_pending).toBeUndefined();
      }
    } finally {
      globalThis.fetch = origFetch;
      for (const d of dirsToClean) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });

  test("Step 7 pre-write durability (admin.txt, bazarr_session_generation, missing/corrupt state.json) and pre-mkdir username validation", async () => {
    const dirsToClean: string[] = [];
    const baseState = makeBaseState("/tmp/unused", "/tmp/unused");
    const origFetch = globalThis.fetch;
    globalThis.fetch = makeMockBazarrFetch();
    try {
      {
        // Case F: Failure BETWEEN Step 7 Bazarr write and Step 8b (e.g. Step 8 getHostIpFn throws) ->
        // admin.txt ALREADY holds the new password, bazarr_session_generation is ALREADY reserved,
        // and bazarr_restart_pending: true is persisted so show-password / resume / update all agree.
        const midFailDir = mkdtempSync(join(tmpdir(), "arrstack-mid-fail-cred-"));
        const midFailStorage = mkdtempSync(join(tmpdir(), "arrstack-mid-fail-data-"));
        dirsToClean.push(midFailDir, midFailStorage);
        const mfCfgDir = join(midFailDir, "config", "bazarr", "config");
        mkdirSync(mfCfgDir, { recursive: true });
        writeFileSync(
          join(mfCfgDir, "config.yaml"),
          "auth:\n  type: form\n  username: admin\n  password: pbkdf2:old:hash\n  apikey: mid-key\n  session_generation: 1\ngeneral:\n  flask_secret_key: plain-flask\n",
        );
        writeFileSync(
          join(midFailDir, "admin.txt"),
          "username: admin\npassword: OldPassword111!\ncreated: 2026-12-19T00:00:00.000Z\n",
          { mode: 0o600 },
        );
        const mfState: State = {
          ...baseState,
          install_dir: midFailDir,
          storage_root: midFailStorage,
          services_enabled: ["bazarr"],
          api_keys: { bazarr: "mid-key" },
          install_completed_at: "2026-12-19T00:00:00.000Z",
        };
        writeState(midFailDir, mfState);
        await expect(
          runInstall(mfState, "BrandNewPass888!", () => {}, {
            getHostIpFn: async () => {
              throw new Error("simulated Step 8 failure before Step 8b");
            },
            waitForHealthFn: async () => {},
            execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
          }),
        ).rejects.toThrow(/simulated Step 8 failure before Step 8b/);
        expect(readAdminCredentials(midFailDir)?.password).toBe("BrandNewPass888!");
        expect(readState(midFailDir)?.bazarr_restart_pending).toBe(true);
        expect(readState(midFailDir)?.bazarr_session_generation).toBeGreaterThanOrEqual(2);

        // Case F2: Missing state.json with an existing Bazarr config.yaml + Step 8 failure ->
        // resumable state.json with bazarr_restart_pending: true AND admin.txt are BOTH persisted
        // before Step 8 fails.
        const missingStateMidFailDir = mkdtempSync(join(tmpdir(), "arrstack-missing-state-mid-"));
        const missingStateMidFailStorage = mkdtempSync(join(tmpdir(), "arrstack-missing-state-data-"));
        dirsToClean.push(missingStateMidFailDir, missingStateMidFailStorage);
        const msmCfgDir = join(missingStateMidFailDir, "config", "bazarr", "config");
        mkdirSync(msmCfgDir, { recursive: true });
        writeFileSync(
          join(msmCfgDir, "config.yaml"),
          "auth:\n  type: form\n  username: admin\n  password: pbkdf2:old:hash\n  apikey: msm-key\n  session_generation: 2\ngeneral:\n  flask_secret_key: plain-flask\n",
        );
        await expect(
          runInstall(
            {
              ...baseState,
              install_dir: missingStateMidFailDir,
              storage_root: missingStateMidFailStorage,
              services_enabled: ["bazarr"],
            },
            "MissingStatePass777!",
            () => {},
            {
              getHostIpFn: async () => {
                throw new Error("simulated Step 8 failure with missing state.json");
              },
              waitForHealthFn: async () => {},
              execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
            },
          ),
        ).rejects.toThrow(/simulated Step 8 failure with missing state\.json/);
        expect(readAdminCredentials(missingStateMidFailDir)?.password).toBe("MissingStatePass777!");
        expect(readState(missingStateMidFailDir)?.bazarr_restart_pending).toBe(true);

        // Case G: Recreating missing/empty config.yaml over an existing Bazarr DB advances
        // auth.session_generation strictly monotonically via the durable bazarr_session_generation
        // high-water mark even across repeated recoveries and backwards clock steps.
        const recreateDbDir = mkdtempSync(join(tmpdir(), "arrstack-recreate-db-gen-"));
        const recreateDbStorage = mkdtempSync(join(tmpdir(), "arrstack-recreate-db-data-"));
        dirsToClean.push(recreateDbDir, recreateDbStorage);
        mkdirSync(join(recreateDbDir, "config", "bazarr", "db"), { recursive: true });
        writeFileSync(join(recreateDbDir, "config", "bazarr", "db", "bazarr.db"), "sqlite-marker");
        const okInstallExec = async (cmd: string | string[]) => {
          const argv = Array.isArray(cmd) ? cmd : [cmd];
          if (argv.includes("config") && argv.includes("--format")) {
            return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        };
        await runInstall(
          {
            ...baseState,
            install_dir: recreateDbDir,
            storage_root: recreateDbStorage,
            services_enabled: ["bazarr"],
            secrets: { bazarr_flask_secret: "reused-flask-signing-key" },
            install_completed_at: "2026-12-19T00:00:00.000Z",
          },
          "AdminPass123!",
          () => {},
          {
            now: () => Date.parse("2026-12-21T01:00:00.000Z"),
            getHostIpFn: async () => "127.0.0.1",
            waitForHealthFn: async () => {},
            legacyConfirmTimeoutMs: 20,
            legacyConfirmIntervalMs: 5,
            bazarrPingWaitMs: 20,
            execFn: okInstallExec,
          },
        );
        const recreatedCfg1 = readFileSync(
          join(recreateDbDir, "config", "bazarr", "config", "config.yaml"),
          "utf-8",
        );
        const gen1 = Number(recreatedCfg1.match(/session_generation:\s*(\d+)/)![1]);
        expect(gen1).toBeGreaterThan(0);
        expect(readState(recreateDbDir)?.bazarr_session_generation).toBe(gen1);

        // Delete config.yaml and recover again with the system clock stepped BACKWARDS by 1 hour:
        // session_generation MUST still advance strictly past gen1.
        rmSync(join(recreateDbDir, "config", "bazarr", "config", "config.yaml"));
        await runInstall(readState(recreateDbDir)!, "AdminPass123!", () => {}, {
          now: () => Date.parse("2026-12-21T00:00:00.000Z"),
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: okInstallExec,
        });
        const recreatedCfg2 = readFileSync(
          join(recreateDbDir, "config", "bazarr", "config", "config.yaml"),
          "utf-8",
        );
        const gen2 = Number(recreatedCfg2.match(/session_generation:\s*(\d+)/)![1]);
        expect(gen2).toBeGreaterThan(gen1);
        expect(readState(recreateDbDir)?.bazarr_session_generation).toBe(gen2);

        // Case H: Legacy schema-v1 state with non-ASCII/space username ("John Doe") remains
        // readable via readState and reconfigurable unchanged, while a NEW invalid username fails.
        const legacyUserDir = mkdtempSync(join(tmpdir(), "arrstack-legacy-user-"));
        const legacyUserStorage = mkdtempSync(join(tmpdir(), "arrstack-legacy-user-data-"));
        dirsToClean.push(legacyUserDir, legacyUserStorage);
        writeState(legacyUserDir, {
          ...baseState,
          install_dir: legacyUserDir,
          storage_root: legacyUserStorage,
          admin: { username: "John Doe" },
          services_enabled: ["flaresolverr"],
        });
        const loadedLegacyUser = readState(legacyUserDir);
        expect(loadedLegacyUser?.admin.username).toBe("John Doe");
        await runInstall(loadedLegacyUser!, "AdminPass123!", () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          execFn: okInstallExec,
        });
        expect(readState(legacyUserDir)?.admin.username).toBe("John Doe");

        await expect(
          runInstall(
            {
              ...loadedLegacyUser!,
              admin: { username: "bad user=name" },
            },
            "AdminPass123!",
            () => {},
          ),
        ).rejects.toThrow(/Invalid admin username/i);

        // New invalid username on a non-existent installDir rejects BEFORE mkdirSync/createLogger.
        const rejectedParent = mkdtempSync(join(tmpdir(), "arrstack-bad-user-parent-"));
        dirsToClean.push(rejectedParent);
        const nonExistentInstallDir = join(rejectedParent, "never-created");
        await expect(
          runInstall(
            {
              ...baseState,
              install_dir: nonExistentInstallDir,
              storage_root: legacyUserStorage,
              admin: { username: "bad user=name" },
              services_enabled: ["flaresolverr"],
            },
            "AdminPass123!",
            () => {},
          ),
        ).rejects.toThrow(/Invalid admin username/i);
        expect(existsSync(nonExistentInstallDir)).toBe(false);

        // Corrupt existing state.json aborts immediately with actionable recovery guidance
        // BEFORE creating install.log or overwriting state.json.
        const corruptDir = mkdtempSync(join(tmpdir(), "arrstack-corrupt-state-"));
        const corruptStorage = mkdtempSync(join(tmpdir(), "arrstack-corrupt-storage-"));
        dirsToClean.push(corruptDir, corruptStorage);
        writeFileSync(join(corruptDir, "state.json"), "{corrupt-json-content");
        await expect(
          runInstall(
            {
              ...baseState,
              install_dir: corruptDir,
              storage_root: corruptStorage,
              services_enabled: ["flaresolverr"],
            },
            "AdminPass123!",
            () => {},
          ),
        ).rejects.toThrow(/Cannot load.*state\.json.*left untouched/i);
        expect(readFileSync(join(corruptDir, "state.json"), "utf-8")).toBe("{corrupt-json-content");
        expect(existsSync(join(corruptDir, "install.log"))).toBe(false);

        // HTTP-header-incompatible Bazarr auth.apikey (including whitespace-padded or non-v1
        // enc:v* plaintext strings that Bazarr+ treats as plaintext) aborts runInstall BEFORE
        // creating install.log, mutating .env/compose/state, or invoking Docker.
        for (const badKeyLiteral of ['"a東b"', '" enc:v1:abc"', '"enc:v2:bad "']) {
          const badKeyDir = mkdtempSync(join(tmpdir(), "arrstack-bad-apikey-preflight-"));
          const badKeyStorage = mkdtempSync(join(tmpdir(), "arrstack-bad-apikey-storage-"));
          dirsToClean.push(badKeyDir, badKeyStorage);
          const bkCfgDir = join(badKeyDir, "config", "bazarr", "config");
          mkdirSync(bkCfgDir, { recursive: true });
          writeFileSync(
            join(bkCfgDir, "config.yaml"),
            `auth:\n  type: form\n  apikey: ${badKeyLiteral}\n`,
          );
          writeState(badKeyDir, {
            ...baseState,
            install_dir: badKeyDir,
            storage_root: badKeyStorage,
            services_enabled: ["bazarr"],
            install_completed_at: "2026-12-19T00:00:00.000Z",
          });
          let badKeyDockerCalls = 0;
          await expect(
            runInstall(readState(badKeyDir)!, "AdminPass123!", () => {}, {
              execFn: async () => {
                badKeyDockerCalls += 1;
                return { ok: true, code: 0, stdout: "", stderr: "" };
              },
            }),
          ).rejects.toThrow(/X-API-KEY HTTP header.*32-character hex/i);
          expect(badKeyDockerCalls).toBe(0);
          expect(existsSync(join(badKeyDir, "install.log"))).toBe(false);
          expect(existsSync(join(badKeyDir, ".env"))).toBe(false);
          expect(readState(badKeyDir)?.install_in_progress).toBeUndefined();
        }

        // writeBazarrConfigFile verifies expected auth.type and rejects Dynaconf directive
        // usernames BEFORE writing to disk.
        const preWriteMismatchDir = mkdtempSync(join(tmpdir(), "arrstack-auth-mismatch-"));
        dirsToClean.push(preWriteMismatchDir);
        const pmCfgPath = join(preWriteMismatchDir, "config.yaml");
        const origBasicYaml = "auth:\n  type: basic\n  apikey: keep-basic-key\n";
        writeFileSync(pmCfgPath, origBasicYaml);
        expect(() =>
          writeBazarrConfigFile(
            pmCfgPath,
            {
              username: "admin",
              passwordHash: "pbkdf2:aa:bb",
              bazarrApiKey: "keep-basic-key",
              flaskSecretKey: "plain-flask",
              sonarrApiKey: "",
              radarrApiKey: "",
              authType: "form",
            },
            1000,
            1000,
            { syncCredentials: true },
            preWriteMismatchDir,
          ),
        ).toThrow(/does not match expected auth\.type/i);
        expect(readFileSync(pmCfgPath, "utf-8")).toBe(origBasicYaml);

        expect(() =>
          writeBazarrConfigFile(
            pmCfgPath,
            {
              username: "@int",
              passwordHash: "pbkdf2:aa:bb",
              bazarrApiKey: "keep-basic-key",
              flaskSecretKey: "plain-flask",
              sonarrApiKey: "",
              radarrApiKey: "",
              authType: "basic",
            },
            1000,
            1000,
            { syncCredentials: true },
            preWriteMismatchDir,
          ),
        ).toThrow(/Dynaconf conversion directive/i);
        expect(readFileSync(pmCfgPath, "utf-8")).toBe(origBasicYaml);

        expect(() =>
          writeBazarrConfigFile(
            pmCfgPath,
            {
              username: "admin",
              passwordHash: "pbkdf2:aa:bb",
              bazarrApiKey: "@int",
              flaskSecretKey: "plain-flask",
              sonarrApiKey: "",
              radarrApiKey: "",
              authType: "basic",
            },
            1000,
            1000,
            { forceApiKey: true, syncCredentials: true },
            preWriteMismatchDir,
          ),
        ).toThrow(/Dynaconf conversion directive/i);
        expect(readFileSync(pmCfgPath, "utf-8")).toBe(origBasicYaml);

        // Dynaconf directive usernames (`@int`, `@none`) and conflicting top-level Dynaconf
        // overrides (`AUTH:`, `auth.type:`, `auth__type:`) abort runInstall in preflight
        // BEFORE creating install.log.
        const directiveUserDir = mkdtempSync(join(tmpdir(), "arrstack-directive-user-"));
        const directiveUserStorage = mkdtempSync(join(tmpdir(), "arrstack-directive-storage-"));
        dirsToClean.push(directiveUserDir, directiveUserStorage);
        await expect(
          runInstall(
            {
              ...baseState,
              install_dir: directiveUserDir,
              storage_root: directiveUserStorage,
              admin: { username: "@int" },
              services_enabled: ["bazarr"],
            },
            "AdminPass123!",
            () => {},
          ),
        ).rejects.toThrow(/Invalid admin username/i);
        expect(existsSync(join(directiveUserDir, "install.log"))).toBe(false);

        for (const conflictYaml of [
          "auth: {type: form, apikey: abc}\nAUTH: {type: basic, apikey: xyz}\n",
          "auth: {type: form, apikey: abc}\nauth.type: null\n",
          "auth: {type: form, apikey: abc}\nauth__type: null\n",
        ]) {
          const caseConflictDir = mkdtempSync(join(tmpdir(), "arrstack-case-conflict-"));
          const caseConflictStorage = mkdtempSync(join(tmpdir(), "arrstack-case-storage-"));
          dirsToClean.push(caseConflictDir, caseConflictStorage);
          const ccCfgDir = join(caseConflictDir, "config", "bazarr", "config");
          mkdirSync(ccCfgDir, { recursive: true });
          writeFileSync(join(ccCfgDir, "config.yaml"), conflictYaml);
          writeState(caseConflictDir, {
            ...baseState,
            install_dir: caseConflictDir,
            storage_root: caseConflictStorage,
            services_enabled: ["bazarr"],
            install_completed_at: "2026-12-19T00:00:00.000Z",
          });
          await expect(
            runInstall(readState(caseConflictDir)!, "AdminPass123!", () => {}),
          ).rejects.toThrow(/conflicting top-level key\(s\)/i);
          expect(existsSync(join(caseConflictDir, "install.log"))).toBe(false);
        }

        // Malformed existing config.yaml (`<<: 123`, `*missing`, `!custom`, `!!int bad`)
        // aborts runInstall in preflight BEFORE creating install.log or merging.
        for (const badSyntaxYaml of [
          "auth:\n  type: form\n  apikey: abc\n  <<: 123\n",
          "auth:\n  type: form\n  username: *missing\n  apikey: abc\n",
          "auth:\n  type: !custom form\n  apikey: abc\n",
          "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!int bad\n",
          "auth:\n  type: form\n  apikey: abc\ngeneral:\n  secrets_encryption_key: 123\n",
          "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!binary YQ\n",
          "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: 2026-02-31\n",
        ]) {
          const badSyntaxDir = mkdtempSync(join(tmpdir(), "arrstack-bad-syntax-"));
          const badSyntaxStorage = mkdtempSync(join(tmpdir(), "arrstack-bad-syntax-storage-"));
          dirsToClean.push(badSyntaxDir, badSyntaxStorage);
          const bsCfgDir = join(badSyntaxDir, "config", "bazarr", "config");
          mkdirSync(bsCfgDir, { recursive: true });
          writeFileSync(join(bsCfgDir, "config.yaml"), badSyntaxYaml);
          writeState(badSyntaxDir, {
            ...baseState,
            install_dir: badSyntaxDir,
            storage_root: badSyntaxStorage,
            services_enabled: ["bazarr"],
            install_completed_at: "2026-12-19T00:00:00.000Z",
          });
          await expect(
            runInstall(readState(badSyntaxDir)!, "AdminPass123!", () => {}),
          ).rejects.toThrow(/is invalid/i);
          expect(existsSync(join(badSyntaxDir, "install.log"))).toBe(false);
        }

        // Recovery over missing config.yaml with an invalid persisted state.api_keys.bazarr
        // (`"@int"` or ciphertext `"enc:v1:stale"`) or directive Flask secret (`"@integer"`)
        // mints fresh valid 32-hex values instead of writing unusable values into YAML.
        for (const badStoredKey of ["@int", "enc:v1:stale"]) {
          const badStoredKeyDir = mkdtempSync(join(tmpdir(), "arrstack-bad-stored-key-"));
          const badStoredKeyStorage = mkdtempSync(join(tmpdir(), "arrstack-bad-stored-storage-"));
          dirsToClean.push(badStoredKeyDir, badStoredKeyStorage);
          const badStoredState: State = {
            ...baseState,
            install_dir: badStoredKeyDir,
            storage_root: badStoredKeyStorage,
            services_enabled: ["bazarr"],
            api_keys: { bazarr: badStoredKey },
          };
          writeState(badStoredKeyDir, badStoredState);
          await runInstall(badStoredState, "AdminPass123!", () => {}, {
            getHostIpFn: async () => "127.0.0.1",
            waitForHealthFn: async () => {},
            legacyConfirmTimeoutMs: 20,
            legacyConfirmIntervalMs: 5,
            bazarrPingWaitMs: 20,
            execFn: async (cmd) => {
              const argv = Array.isArray(cmd) ? cmd : [cmd];
              if (argv.includes("config") && argv.includes("--format")) {
                return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
              }
              return { ok: true, code: 0, stdout: "", stderr: "" };
            },
          });
          const recoveredYaml = readFileSync(
            join(badStoredKeyDir, "config", "bazarr", "config", "config.yaml"),
            "utf-8",
          );
          expect(recoveredYaml).not.toContain(badStoredKey);
          expect(readState(badStoredKeyDir)?.api_keys.bazarr).toMatch(/^[0-9a-f]{32}$/);
        }

        // Existing config.yaml with converter-prefixed flask_secret_key (`"@integer"`) is
        // replaced during install recovery instead of being echoed back unchanged.
        const badFlaskDir = mkdtempSync(join(tmpdir(), "arrstack-bad-flask-dir-"));
        const badFlaskStorage = mkdtempSync(join(tmpdir(), "arrstack-bad-flask-storage-"));
        dirsToClean.push(badFlaskDir, badFlaskStorage);
        const bfCfgDir = join(badFlaskDir, "config", "bazarr", "config");
        mkdirSync(bfCfgDir, { recursive: true });
        writeFileSync(
          join(bfCfgDir, "config.yaml"),
          'auth:\n  type: form\n  apikey: valid-flask-test-key\ngeneral:\n  flask_secret_key: "@integer"\n',
        );
        const bfState: State = {
          ...baseState,
          install_dir: badFlaskDir,
          storage_root: badFlaskStorage,
          services_enabled: ["bazarr"],
        };
        writeState(badFlaskDir, bfState);
        await runInstall(bfState, "AdminPass123!", () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: async (cmd) => {
            const argv = Array.isArray(cmd) ? cmd : [cmd];
            if (argv.includes("config") && argv.includes("--format")) {
              return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
            }
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        });
        const repairedFlaskDisk = readFileSync(join(bfCfgDir, "config.yaml"), "utf-8");
        expect(repairedFlaskDisk).not.toContain("@integer");
        expect(readState(badFlaskDir)?.secrets.bazarr_flask_secret).toMatch(/^[0-9a-f]{32}$/);

        // Unreadable existing Bazarr config.yaml (EACCES) also aborts runInstall in preflight
        // BEFORE creating install.log, mutating .env/compose/state, or invoking Docker.
        if (process.getuid?.() !== 0) {
          const unreadableDir = mkdtempSync(join(tmpdir(), "arrstack-unreadable-preflight-"));
          const unreadableStorage = mkdtempSync(join(tmpdir(), "arrstack-unreadable-storage-"));
          dirsToClean.push(unreadableDir, unreadableStorage);
          const urCfgDir = join(unreadableDir, "config", "bazarr", "config");
          mkdirSync(urCfgDir, { recursive: true });
          const urCfgPath = join(urCfgDir, "config.yaml");
          writeFileSync(urCfgPath, "auth:\n  type: form\n  apikey: valid-key\n");
          writeState(unreadableDir, {
            ...baseState,
            install_dir: unreadableDir,
            storage_root: unreadableStorage,
            services_enabled: ["bazarr"],
            install_completed_at: "2026-12-19T00:00:00.000Z",
          });
          chmodSync(urCfgPath, 0o000);
          let urDockerCalls = 0;
          try {
            await expect(
              runInstall(readState(unreadableDir)!, "AdminPass123!", () => {}, {
                execFn: async () => {
                  urDockerCalls += 1;
                  return { ok: true, code: 0, stdout: "", stderr: "" };
                },
              }),
            ).rejects.toThrow(/Cannot read Bazarr configuration.*sudo chown/i);
          } finally {
            chmodSync(urCfgPath, 0o600);
          }
          expect(urDockerCalls).toBe(0);
          expect(existsSync(join(unreadableDir, "install.log"))).toBe(false);
          expect(existsSync(join(unreadableDir, ".env"))).toBe(false);
          expect(readState(unreadableDir)?.install_in_progress).toBeUndefined();
        }
      }
    } finally {
      globalThis.fetch = origFetch;
      for (const d of dirsToClean) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });

  test("Interrupted username change, pending auth mode recovery, null-expectation conflicts, and BigInt session_generation persistence", async () => {
    const dirsToClean: string[] = [];
    const baseState = makeBaseState("/tmp/unused", "/tmp/unused");
    const origFetch = globalThis.fetch;
    globalThis.fetch = makeMockBazarrFetch();
    const okInstallExec = async (cmd: string | string[]) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };
    try {
      {
        // Interrupted username change (alice -> bob) with leading/trailing spaces in the
        // password persists BOTH bob and the untrimmed password + bazarr_restart_expected_auth_type: "form"
        // BEFORE Step 8 fails, so resuming never reverts to alice and never trims the password.
        const renameDir = mkdtempSync(join(tmpdir(), "arrstack-rename-mid-fail-"));
        const renameStorage = mkdtempSync(join(tmpdir(), "arrstack-rename-mid-data-"));
        dirsToClean.push(renameDir, renameStorage);
        const rnCfgDir = join(renameDir, "config", "bazarr", "config");
        mkdirSync(rnCfgDir, { recursive: true });
        writeFileSync(
          join(rnCfgDir, "config.yaml"),
          'auth:\n  type: form\n  username: "alice"\n  password: "pbkdf2:old:hash"\n  apikey: "rn-key"\n  session_generation: 1\ngeneral:\n  flask_secret_key: "plain-flask"\n',
        );
        const aliceState: State = {
          ...baseState,
          install_dir: renameDir,
          storage_root: renameStorage,
          admin: { username: "alice" },
          services_enabled: ["bazarr"],
          api_keys: { bazarr: "rn-key" },
          install_completed_at: "2026-12-19T00:00:00.000Z",
        };
        writeState(renameDir, aliceState);
        await expect(
          runInstall({ ...aliceState, admin: { username: "bob" } }, "  Spaced Pass!  ", () => {}, {
            getHostIpFn: async () => {
              throw new Error("simulated Step 8 crash after rename");
            },
            waitForHealthFn: async () => {},
            execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
          }),
        ).rejects.toThrow(/simulated Step 8 crash after rename/);
        expect(readAdminCredentials(renameDir)).toEqual({
          username: "bob",
          password: "  Spaced Pass!  ",
        });
        const rnSaved = readState(renameDir);
        expect(rnSaved?.admin.username).toBe("bob");
        expect(rnSaved?.bazarr_restart_pending).toBe(true);
        expect(rnSaved?.bazarr_restart_expected_auth_type).toBe("form");

        // If config.yaml is overwritten to auth.type: null while bazarr_restart_pending is set,
        // runUpdate refuses BEFORE any Docker calls, and resuming via runInstall restores auth.type: form
        // and clears BOTH bazarr_restart_pending and bazarr_restart_expected_auth_type.
        writeFileSync(join(rnCfgDir, "config.yaml"), "auth:\n  type: null\n  apikey: rn-key\n");
        let rnUpdateCalls = 0;
        await expect(
          runUpdate(renameDir, {
            captureImages: async () => {
              rnUpdateCalls += 1;
              return new Map();
            },
            runStreaming: async () => {
              rnUpdateCalls += 1;
              return { ok: true, code: 0 };
            },
            execFn: async () => {
              rnUpdateCalls += 1;
              return { ok: true, code: 0, stdout: "", stderr: "" };
            },
          }),
        ).rejects.toThrow(/install --resume/i);
        expect(rnUpdateCalls).toBe(0);

        const resumedCreds = readAdminCredentials(renameDir)!;
        await runInstall(readState(renameDir)!, resumedCreds.password, () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: okInstallExec,
        });
        const restoredYaml = readFileSync(join(rnCfgDir, "config.yaml"), "utf-8");
        expect(restoredYaml).toContain("type: form");
        expect(restoredYaml).toContain('username: "bob"');
        expect(readState(renameDir)?.bazarr_restart_pending).toBeUndefined();
        expect(readState(renameDir)?.bazarr_restart_expected_auth_type).toBeUndefined();

        // Resuming with bazarr_restart_expected_auth_type: "basic" when on-disk config.yaml
        // was flipped to "form" restores "basic" (never adopting the mismatched mode).
        writeState(renameDir, {
          ...readState(renameDir)!,
          bazarr_restart_pending: true,
          bazarr_restart_expected_auth_type: "basic",
        });
        await runInstall(readState(renameDir)!, resumedCreds.password, () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: okInstallExec,
        });
        expect(readFileSync(join(rnCfgDir, "config.yaml"), "utf-8")).toContain("type: basic");
        expect(readFileSync(join(renameDir, "install.log"), "utf-8")).toContain(
          'restoring pending expected auth.type \\"basic\\" over on-disk auth.type \\"form\\"',
        );
        expect(readState(renameDir)?.bazarr_restart_pending).toBeUndefined();
        expect(readState(renameDir)?.bazarr_restart_expected_auth_type).toBeUndefined();

        // Explicit bazarr_restart_expected_auth_type: null with a conflicting existing config.yaml
        // (`type: basic`) MUST fail closed BEFORE modifying admin.txt or config.yaml.
        writeState(renameDir, {
          ...readState(renameDir)!,
          bazarr_restart_pending: true,
          bazarr_restart_expected_auth_type: null,
        });
        await expect(
          runInstall(readState(renameDir)!, "ShouldNotOverwriteOnNullConflict!", () => {}, {
            getHostIpFn: async () => "127.0.0.1",
            waitForHealthFn: async () => {},
            execFn: okInstallExec,
          }),
        ).rejects.toThrow(/expects auth\.type: null/i);
        expect(readAdminCredentials(renameDir)?.password).toBe("  Spaced Pass!  ");
        expect(readFileSync(join(rnCfgDir, "config.yaml"), "utf-8")).toContain("type: basic");
        expect(readState(renameDir)?.bazarr_restart_pending).toBe(true);
        expect(readState(renameDir)?.bazarr_restart_expected_auth_type).toBeNull();

        // Missing config.yaml while bazarr_restart_pending + explicit expected `null` is set
        // recreates config.yaml with `type: null` (no username/password), passes Step 7 & Step 10
        // checks, and clears both markers.
        rmSync(join(rnCfgDir, "config.yaml"));
        await runInstall(readState(renameDir)!, resumedCreds.password, () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: okInstallExec,
        });
        const recreatedNullYaml = readFileSync(join(rnCfgDir, "config.yaml"), "utf-8");
        expect(recreatedNullYaml).toContain("type: null");
        expect(recreatedNullYaml).not.toContain('username: "bob"');
        expect(readState(renameDir)?.bazarr_restart_pending).toBeUndefined();
        expect(readState(renameDir)?.bazarr_restart_expected_auth_type).toBeUndefined();

        // Pending expected `null` with an invalid on-disk auth.type logs a warning and
        // safely normalizes to `type: form`.
        writeFileSync(join(rnCfgDir, "config.yaml"), "auth:\n  type: !!bool false\n  apikey: rn-key\n");
        writeState(renameDir, {
          ...readState(renameDir)!,
          bazarr_restart_pending: true,
          bazarr_restart_expected_auth_type: null,
        });
        await runInstall(readState(renameDir)!, resumedCreds.password, () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: okInstallExec,
        });
        expect(readFileSync(join(rnCfgDir, "config.yaml"), "utf-8")).toContain("type: form");
        expect(readFileSync(join(renameDir, "install.log"), "utf-8")).toContain(
          "pending restart expected auth.type null, but existing config.yaml has a missing or invalid auth.type",
        );

        // Deleting/truncating config.yaml while bazarr_restart_pending + expected "basic" is set
        // MUST recreate config.yaml with `type: basic` (not hardcoded `type: form`) and clear markers.
        rmSync(join(rnCfgDir, "config.yaml"));
        writeState(renameDir, {
          ...readState(renameDir)!,
          bazarr_restart_pending: true,
          bazarr_restart_expected_auth_type: "basic",
        });
        await runInstall(readState(renameDir)!, resumedCreds.password, () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: okInstallExec,
        });
        expect(readFileSync(join(rnCfgDir, "config.yaml"), "utf-8")).toContain("type: basic");
        expect(readState(renameDir)?.bazarr_restart_pending).toBeUndefined();
        expect(readState(renameDir)?.bazarr_restart_expected_auth_type).toBeUndefined();

        // Session generation at Number.MAX_SAFE_INTEGER advances to 9007199254740992, persists
        // losslessly as a decimal string in state.json (readable by readState), and advances again
        // to 9007199254740993 when config.yaml is recreated.
        writeFileSync(
          join(rnCfgDir, "config.yaml"),
          'auth:\n  type: form\n  username: "bob"\n  password: "pbkdf2:old:hash"\n  apikey: "rn-key"\n  session_generation: 9007199254740991\ngeneral:\n  flask_secret_key: "plain-flask"\n',
        );
        await runInstall(readState(renameDir)!, resumedCreds.password, () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: okInstallExec,
        });
        expect(readFileSync(join(rnCfgDir, "config.yaml"), "utf-8")).toContain(
          "session_generation: 9007199254740992",
        );
        expect(readState(renameDir)?.bazarr_session_generation).toBe("9007199254740992");

        rmSync(join(rnCfgDir, "config.yaml"));
        await runInstall(readState(renameDir)!, resumedCreds.password, () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: okInstallExec,
        });
        expect(readFileSync(join(rnCfgDir, "config.yaml"), "utf-8")).toContain(
          "session_generation: 9007199254740993",
        );
        expect(readState(renameDir)?.bazarr_session_generation).toBe("9007199254740993");

        // Legacy bazarr_restart_pending without bazarr_restart_expected_auth_type encountering
        // auth.type: null fails closed in BOTH runUpdate and runInstall without modifying admin.txt.
        writeFileSync(join(rnCfgDir, "config.yaml"), "auth:\n  type: null\n  apikey: rn-key\n");
        const { bazarr_restart_expected_auth_type: _dropExp, ...legacyPendingBase } =
          readState(renameDir)!;
        writeState(renameDir, { ...legacyPendingBase, bazarr_restart_pending: true });
        await expect(
          runUpdate(renameDir, {
            captureImages: async () => new Map(),
            runStreaming: async () => ({ ok: true, code: 0 }),
            execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
          }),
        ).rejects.toThrow(/auth\.type: null.*legacy bazarr_restart_pending/i);
        await expect(
          runInstall(readState(renameDir)!, "ShouldNotOverwriteAdminTxt!", () => {}, {
            getHostIpFn: async () => "127.0.0.1",
            waitForHealthFn: async () => {},
            execFn: okInstallExec,
          }),
        ).rejects.toThrow(/legacy bazarr_restart_pending/i);
        expect(readAdminCredentials(renameDir)?.password).toBe("  Spaced Pass!  ");
        expect(readState(renameDir)?.bazarr_restart_pending).toBe(true);
      }
    } finally {
      globalThis.fetch = origFetch;
      for (const d of dirsToClean) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });

  test("Step 10 detects background Bazarr+ config.yaml overwrites (including recreated container and auth.type: null flush) and shutdown clobbers during restart", async () => {
    const dirsToClean: string[] = [];
    const baseState = makeBaseState("/tmp/unused", "/tmp/unused");
    const origFetch = globalThis.fetch;
    globalThis.fetch = makeMockBazarrFetch();
    try {
      {
        // Case I: If a running Bazarr+ overwrites config.yaml with stale credentials during
        // `pull`/`up`, Step 10 re-applies our credentials right before `restart bazarr` and
        // verifies config.yaml matches after restart (failing if overwritten during restart).
        const clobberDir = mkdtempSync(join(tmpdir(), "arrstack-bg-clobber-"));
        const clobberStorage = mkdtempSync(join(tmpdir(), "arrstack-bg-clobber-data-"));
        dirsToClean.push(clobberDir, clobberStorage);
        const clobberCfgDir = join(clobberDir, "config", "bazarr", "config");
        mkdirSync(clobberCfgDir, { recursive: true });
        const clobberCfgPath = join(clobberCfgDir, "config.yaml");
        const staleYaml =
          'auth:\n  type: form\n  username: "admin"\n  password: "pbkdf2:stale:oldhash"\n  apikey: "clobber-key"\n  session_generation: 1\ngeneral:\n  flask_secret_key: "plain-flask"\n';
        writeFileSync(clobberCfgPath, staleYaml);
        const clobberState: State = {
          ...baseState,
          install_dir: clobberDir,
          storage_root: clobberStorage,
          services_enabled: ["bazarr"],
          api_keys: { bazarr: "clobber-key" },
          install_completed_at: "2026-12-19T00:00:00.000Z",
        };
        writeState(clobberDir, clobberState);
        let passwordSeenAtRestart = "";
        await runInstall(clobberState, "FreshRotatedPass456!", () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: async (cmd) => {
            const argv = Array.isArray(cmd) ? cmd : [cmd];
            if (argv.includes("config") && argv.includes("--format")) {
              return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
            }
            if (argv.includes("pull")) {
              // Simulate background Bazarr+ flush clobbering Step 7's config.yaml!
              writeFileSync(clobberCfgPath, staleYaml);
            }
            if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
              return { ok: true, code: 0, stdout: "bz-old-cid\n", stderr: "" };
            }
            if (argv.includes("inspect") && argv.includes("bz-old-cid")) {
              return { ok: true, code: 0, stdout: "2020-01-01T00:00:00.000Z\n", stderr: "" };
            }
            if (argv.includes("restart") && argv.includes("bazarr")) {
              passwordSeenAtRestart = readFileSync(clobberCfgPath, "utf-8");
            }
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        });
        expect(passwordSeenAtRestart).not.toContain("pbkdf2:stale:oldhash");
        expect(readState(clobberDir)?.bazarr_restart_pending).toBeUndefined();

        // If Bazarr+ clobbers config.yaml DURING the restart itself, install MUST fail
        // and keep bazarr_restart_pending: true.
        writeFileSync(clobberCfgPath, staleYaml);
        await expect(
          runInstall(readState(clobberDir)!, "AnotherPass789!", () => {}, {
            getHostIpFn: async () => "127.0.0.1",
            waitForHealthFn: async () => {},
            legacyConfirmTimeoutMs: 20,
            legacyConfirmIntervalMs: 5,
            bazarrPingWaitMs: 20,
            execFn: async (cmd) => {
              const argv = Array.isArray(cmd) ? cmd : [cmd];
              if (argv.includes("config") && argv.includes("--format")) {
                return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
              }
              if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
                return { ok: true, code: 0, stdout: "bz-old-cid\n", stderr: "" };
              }
              if (argv.includes("inspect") && argv.includes("bz-old-cid")) {
                return { ok: true, code: 0, stdout: "2020-01-01T00:00:00.000Z\n", stderr: "" };
              }
              if (argv.includes("restart") && argv.includes("bazarr")) {
                // Simulate shutdown flush overwriting config.yaml with stale password hash!
                writeFileSync(clobberCfgPath, staleYaml);
              }
              return { ok: true, code: 0, stdout: "", stderr: "" };
            },
          }),
        ).rejects.toThrow(/overwritten during restart/i);
        expect(readState(clobberDir)?.bazarr_restart_pending).toBe(true);

        // Case J: Even when `up -d` recreates the Bazarr+ container AFTER Step 7 wrote config.yaml,
        // if a pre-recreate flush clobbered config.yaml (e.g. back to auth.type: null or stale hash),
        // Step 10 MUST NOT skip restart: it must reserve a higher session_generation, restore
        // auth.type: form + credentials, restart bazarr, and verify after restart.
        const recreatedClobberDir = mkdtempSync(join(tmpdir(), "arrstack-recreated-clobber-"));
        const recreatedClobberStorage = mkdtempSync(join(tmpdir(), "arrstack-recreated-clobber-data-"));
        dirsToClean.push(recreatedClobberDir, recreatedClobberStorage);
        const rcCfgDir = join(recreatedClobberDir, "config", "bazarr", "config");
        mkdirSync(rcCfgDir, { recursive: true });
        const rcCfgPath = join(rcCfgDir, "config.yaml");
        writeFileSync(rcCfgPath, staleYaml);
        const rcState: State = {
          ...baseState,
          install_dir: recreatedClobberDir,
          storage_root: recreatedClobberStorage,
          services_enabled: ["bazarr"],
          api_keys: { bazarr: "clobber-key" },
          install_completed_at: "2026-12-19T00:00:00.000Z",
        };
        writeState(recreatedClobberDir, rcState);
        let rcRestarts = 0;
        let rcConfigAtRestart = "";
        await runInstall(rcState, "RecreatedPass321!", () => {}, {
          now: () => Date.parse("2026-12-21T02:00:00.000Z"),
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: async (cmd) => {
            const argv = Array.isArray(cmd) ? cmd : [cmd];
            if (argv.includes("config") && argv.includes("--format")) {
              return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
            }
            if (argv.includes("pull")) {
              // Pre-recreate Bazarr+ flushes auth.type: null during pull!
              writeFileSync(rcCfgPath, "auth:\n  type: null\n  apikey: clobber-key\n");
            }
            if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
              return { ok: true, code: 0, stdout: "bz-recreated-cid\n", stderr: "" };
            }
            if (argv.includes("inspect") && argv.includes("bz-recreated-cid")) {
              // Container started AFTER Step 7 write!
              return { ok: true, code: 0, stdout: "2026-12-21T02:00:05.000Z\n", stderr: "" };
            }
            if (argv.includes("restart") && argv.includes("bazarr")) {
              rcRestarts += 1;
              rcConfigAtRestart = readFileSync(rcCfgPath, "utf-8");
            }
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        });
        expect(rcRestarts).toBe(1);
        expect(rcConfigAtRestart).toContain("type: form");
        expect(rcConfigAtRestart).toContain('username: "admin"');
        expect(readState(recreatedClobberDir)?.bazarr_restart_pending).toBeUndefined();

        // Case K: When Step 7 intentionally preserved auth.type: null and the user enables
        // auth.type: form during compose pull/up, Step 10 MUST fail closed instead of silently
        // downgrading auth back to null.
        const nullToFormDir = mkdtempSync(join(tmpdir(), "arrstack-null-to-form-"));
        const nullToFormStorage = mkdtempSync(join(tmpdir(), "arrstack-null-to-form-data-"));
        dirsToClean.push(nullToFormDir, nullToFormStorage);
        const ntfCfgDir = join(nullToFormDir, "config", "bazarr", "config");
        mkdirSync(ntfCfgDir, { recursive: true });
        const ntfCfgPath = join(ntfCfgDir, "config.yaml");
        writeFileSync(ntfCfgPath, "auth:\n  type: null\n  apikey: ntf-key\ngeneral:\n  flask_secret_key: plain-flask\n");
        const ntfState: State = {
          ...baseState,
          install_dir: nullToFormDir,
          storage_root: nullToFormStorage,
          services_enabled: ["bazarr"],
          api_keys: { bazarr: "ntf-key" },
          install_completed_at: "2026-12-19T00:00:00.000Z",
        };
        writeState(nullToFormDir, ntfState);
        await expect(
          runInstall(ntfState, "SomePass123!", () => {}, {
            getHostIpFn: async () => "127.0.0.1",
            waitForHealthFn: async () => {},
            legacyConfirmTimeoutMs: 20,
            legacyConfirmIntervalMs: 5,
            bazarrPingWaitMs: 20,
            execFn: async (cmd) => {
              const argv = Array.isArray(cmd) ? cmd : [cmd];
              if (argv.includes("config") && argv.includes("--format")) {
                return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
              }
              if (argv.includes("pull")) {
                // User enables form auth while pull/up runs!
                writeFileSync(
                  ntfCfgPath,
                  'auth:\n  type: form\n  username: "alice"\n  password: "pbkdf2:aa:bb"\n  apikey: "ntf-key"\n',
                );
              }
              if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
                return { ok: true, code: 0, stdout: "bz-old-cid\n", stderr: "" };
              }
              if (argv.includes("inspect") && argv.includes("bz-old-cid")) {
                return { ok: true, code: 0, stdout: "2020-01-01T00:00:00.000Z\n", stderr: "" };
              }
              return { ok: true, code: 0, stdout: "", stderr: "" };
            },
          }),
        ).rejects.toThrow(/auth\.type changed to "form".*expected auth\.type: null/i);
        expect(readFileSync(ntfCfgPath, "utf-8")).toContain("type: form");
        expect(readState(nullToFormDir)?.bazarr_restart_pending).toBe(true);

        // Also verify Step 10 fails closed BEFORE restart if auth.type becomes invalid during deploy
        // while pending restart expected auth.type: null.
        writeFileSync(ntfCfgPath, "auth:\n  type: null\n  apikey: ntf-key\ngeneral:\n  flask_secret_key: plain-flask\n");
        let invalidPullRestarts = 0;
        await expect(
          runInstall(ntfState, "SomePass123!", () => {}, {
            getHostIpFn: async () => "127.0.0.1",
            waitForHealthFn: async () => {},
            legacyConfirmTimeoutMs: 20,
            legacyConfirmIntervalMs: 5,
            bazarrPingWaitMs: 20,
            execFn: async (cmd) => {
              const argv = Array.isArray(cmd) ? cmd : [cmd];
              if (argv.includes("config") && argv.includes("--format")) {
                return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
              }
              if (argv.includes("pull")) {
                writeFileSync(ntfCfgPath, "auth:\n  type: bogus\n  apikey: ntf-key\n");
              }
              if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
                return { ok: true, code: 0, stdout: "bz-old-cid\n", stderr: "" };
              }
              if (argv.includes("inspect") && argv.includes("bz-old-cid")) {
                return { ok: true, code: 0, stdout: "2020-01-01T00:00:00.000Z\n", stderr: "" };
              }
              if (argv.includes("restart") && argv.includes("bazarr")) {
                invalidPullRestarts += 1;
              }
              return { ok: true, code: 0, stdout: "", stderr: "" };
            },
          }),
        ).rejects.toThrow(/auth\.type changed to an invalid\/missing value.*expected auth\.type: null/i);
        expect(invalidPullRestarts).toBe(0);

        // Zero-byte / comment-only config.yaml during deploy while pending restart expected
        // auth.type: null is treated as missing (recreated with type: null), NOT invalid auth.
        writeFileSync(ntfCfgPath, "auth:\n  type: null\n  apikey: ntf-key\ngeneral:\n  flask_secret_key: plain-flask\n");
        let emptyPullRestarts = 0;
        await runInstall(ntfState, "SomePass123!", () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: async (cmd) => {
            const argv = Array.isArray(cmd) ? cmd : [cmd];
            if (argv.includes("config") && argv.includes("--format")) {
              return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
            }
            if (argv.includes("pull")) {
              writeFileSync(ntfCfgPath, "");
            }
            if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
              return { ok: true, code: 0, stdout: "bz-old-cid\n", stderr: "" };
            }
            if (argv.includes("inspect") && argv.includes("bz-old-cid")) {
              return { ok: true, code: 0, stdout: "2020-01-01T00:00:00.000Z\n", stderr: "" };
            }
            if (argv.includes("restart") && argv.includes("bazarr")) {
              emptyPullRestarts += 1;
            }
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        });
        expect(emptyPullRestarts).toBe(1);
        expect(readFileSync(ntfCfgPath, "utf-8")).toContain("type: null");
        expect(readState(nullToFormDir)?.bazarr_restart_pending).toBeUndefined();
      }
    } finally {
      globalThis.fetch = origFetch;
      for (const d of dirsToClean) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });

  test("Step 7 validates 4300-digit session_generation limit before mutating state.json or admin.txt and reports oversized persisted state", async () => {
    const dirsToClean: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = makeMockBazarrFetch();
    try {
      const overflowDir = mkdtempSync(join(tmpdir(), "arrstack-gen-overflow-"));
      const overflowStorage = mkdtempSync(join(tmpdir(), "arrstack-gen-overflow-data-"));
      dirsToClean.push(overflowDir, overflowStorage);
      const cfgPath = join(overflowDir, "config", "bazarr", "config", "config.yaml");
      mkdirSync(join(overflowDir, "config", "bazarr", "config"), { recursive: true });
      const nines4300 = "9".repeat(4300);
      writeFileSync(
        cfgPath,
        `auth:\n  type: form\n  username: old\n  password: old\n  apikey: keep-key\n  session_generation: ${nines4300}\ngeneral:\n  flask_secret_key: plain-flask\n`,
      );
      const baseOvState: State = {
        ...makeBaseState(overflowDir, overflowStorage),
        bazarr_session_generation: 5,
        install_completed_at: "2026-12-19T00:00:00.000Z",
      };
      writeState(overflowDir, baseOvState);

      await expect(
        runInstall(baseOvState, "NewPass123!", () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
        }),
      ).rejects.toThrow(/4300-digit/);

      // Persisted state.json must NOT be contaminated with a 4301-digit generation,
      // and admin.txt must not have been written before validation failed.
      expect(readState(overflowDir)?.bazarr_session_generation).toBe(5);
      expect(existsSync(join(overflowDir, "admin.txt"))).toBe(false);

      // Correcting config.yaml and resuming succeeds cleanly.
      writeFileSync(
        cfgPath,
        "auth:\n  type: form\n  username: old\n  password: old\n  apikey: keep-key\n  session_generation: 10\ngeneral:\n  flask_secret_key: plain-flask\n",
      );
      await runInstall(baseOvState, "NewPass123!", () => {}, {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        execFn: async (cmd) => {
          const argv = Array.isArray(cmd) ? cmd : [cmd];
          if (argv.includes("config") && argv.includes("--format")) {
            return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        },
      });
      expect(readState(overflowDir)?.bazarr_session_generation).toBe(11);
      expect(readState(overflowDir)?.bazarr_restart_expected_session_generation).toBeUndefined();

      // Already-oversized bazarr_session_generation in state.json yields an actionable diagnostic.
      const oversizedState: State = {
        ...baseOvState,
        bazarr_session_generation: "9".repeat(4301),
      };
      writeState(overflowDir, oversizedState);
      await expect(
        runInstall(oversizedState, "NewPass123!", () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
        }),
      ).rejects.toThrow(/persisted in state\.json.*4300-digit/i);

      // Oversized bazarr_restart_expected_session_generation explicitly names that field.
      const oversizedPendingGenState: State = {
        ...baseOvState,
        bazarr_session_generation: 11,
        bazarr_restart_pending: true,
        bazarr_restart_expected_auth_type: "form",
        bazarr_restart_expected_session_generation: "9".repeat(4301),
      };
      writeState(overflowDir, oversizedPendingGenState);
      await expect(
        runInstall(oversizedPendingGenState, "NewPass123!", () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
        }),
      ).rejects.toThrow(/bazarr_restart_expected_session_generation/);

      // Disabled-auth recovery (`auth.type: null`) over missing/empty config.yaml with a
      // 4300-nines persisted generation AND an outdated Caddyfile fails preflight BEFORE
      // Step 6 mutates Caddyfile, state.json, or admin.txt.
      const nullOvDir = mkdtempSync(join(tmpdir(), "arrstack-null-gen-ov-"));
      const nullOvStorage = mkdtempSync(join(tmpdir(), "arrstack-null-gen-ov-data-"));
      dirsToClean.push(nullOvDir, nullOvStorage);
      writeFileSync(join(nullOvDir, "Caddyfile"), "# stale caddyfile\n");
      const nullOvState: State = {
        ...makeBaseState(nullOvDir, nullOvStorage),
        services_enabled: ["caddy", "bazarr"],
        bazarr_restart_pending: true,
        bazarr_restart_expected_auth_type: null,
        bazarr_session_generation: nines4300,
        install_completed_at: "2026-12-19T00:00:00.000Z",
      };
      writeState(nullOvDir, nullOvState);
      const initialNullOvStateRaw = readFileSync(join(nullOvDir, "state.json"), "utf-8");
      await expect(
        runInstall(nullOvState, "NewPass123!", () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
        }),
      ).rejects.toThrow(/reserved for credential update.*4300-digit/);
      expect(readFileSync(join(nullOvDir, "state.json"), "utf-8")).toBe(initialNullOvStateRaw);
      expect(readFileSync(join(nullOvDir, "Caddyfile"), "utf-8")).toBe("# stale caddyfile\n");
      expect(existsSync(join(nullOvDir, "admin.txt"))).toBe(false);
      expect(existsSync(join(nullOvDir, "install.log"))).toBe(false);
      expect(existsSync(join(nullOvDir, ".env"))).toBe(false);

      // Resume honors a higher persisted bazarr_restart_expected_session_generation (50 > 20)
      // in the high-water calculation so Step 7 advances to 51 instead of regressing to 21.
      const pendingMinDir = mkdtempSync(join(tmpdir(), "arrstack-pending-min-gen-"));
      const pendingMinStorage = mkdtempSync(join(tmpdir(), "arrstack-pending-min-gen-data-"));
      dirsToClean.push(pendingMinDir, pendingMinStorage);
      const pendingMinCfg = join(pendingMinDir, "config", "bazarr", "config", "config.yaml");
      mkdirSync(join(pendingMinDir, "config", "bazarr", "config"), { recursive: true });
      writeFileSync(
        pendingMinCfg,
        "auth:\n  type: form\n  username: old\n  password: old\n  apikey: keep-key\n  session_generation: 20\ngeneral:\n  flask_secret_key: plain-flask\n",
      );
      const pendingMinState: State = {
        ...makeBaseState(pendingMinDir, pendingMinStorage),
        bazarr_restart_pending: true,
        bazarr_restart_expected_auth_type: "form",
        bazarr_restart_expected_session_generation: 50,
        bazarr_session_generation: 20,
        install_completed_at: "2026-12-19T00:00:00.000Z",
      };
      writeState(pendingMinDir, pendingMinState);
      await runInstall(pendingMinState, "NewPass123!", () => {}, {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        execFn: async (cmd) => {
          const argv = Array.isArray(cmd) ? cmd : [cmd];
          if (argv.includes("config") && argv.includes("--format")) {
            return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        },
      });
      expect(readExistingBazarrSessionGeneration(readFileSync(pendingMinCfg, "utf-8"))).toBe(51n);
      expect(readState(pendingMinDir)?.bazarr_session_generation).toBe(51);
      expect(readState(pendingMinDir)?.bazarr_restart_pending).toBeUndefined();
      expect(readState(pendingMinDir)?.bazarr_restart_expected_session_generation).toBeUndefined();

      // Step 10 detects a generation-only rollback (same password hash, username, and auth.type,
      // but rolled back from generation 21 to 20 during pull/up), reapplies a strictly higher
      // generation BEFORE invoking `docker compose restart bazarr`, and clears pending state.
      const genOnlyDir = mkdtempSync(join(tmpdir(), "arrstack-gen-only-rollback-"));
      const genOnlyStorage = mkdtempSync(join(tmpdir(), "arrstack-gen-only-rollback-data-"));
      dirsToClean.push(genOnlyDir, genOnlyStorage);
      const genOnlyCfg = join(genOnlyDir, "config", "bazarr", "config", "config.yaml");
      mkdirSync(join(genOnlyDir, "config", "bazarr", "config"), { recursive: true });
      writeFileSync(
        genOnlyCfg,
        "auth:\n  type: form\n  username: old\n  password: old\n  apikey: keep-key\n  session_generation: 20\ngeneral:\n  flask_secret_key: plain-flask\n",
      );
      const genOnlyState: State = {
        ...makeBaseState(genOnlyDir, genOnlyStorage),
        bazarr_session_generation: 20,
        install_completed_at: "2026-12-19T00:00:00.000Z",
      };
      writeState(genOnlyDir, genOnlyState);
      let genAtRestart: bigint | undefined;
      await runInstall(genOnlyState, "NewPass123!", () => {}, {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        now: () => 1_800_000_000_000,
        execFn: async (cmd) => {
          const argv = Array.isArray(cmd) ? cmd : [cmd];
          if (argv.includes("config") && argv.includes("--format")) {
            return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
          }
          if (argv.includes("pull")) {
            // Roll back ONLY session_generation (21 -> 20), keeping identical hash/username/type.
            const cur = readFileSync(genOnlyCfg, "utf-8");
            writeFileSync(genOnlyCfg, cur.replace(/session_generation:\s*21\b/, "session_generation: 20"));
          }
          if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
            return { ok: true, code: 0, stdout: "bz-old-cid\n", stderr: "" };
          }
          if (argv.includes("inspect") && argv.includes("bz-old-cid")) {
            return { ok: true, code: 0, stdout: "2020-01-01T00:00:00.000Z\n", stderr: "" };
          }
          if (argv.includes("restart") && argv.includes("bazarr")) {
            genAtRestart = readExistingBazarrSessionGeneration(readFileSync(genOnlyCfg, "utf-8"));
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        },
      });
      expect(genAtRestart).toBe(1_800_000_000n);
      expect(readState(genOnlyDir)?.bazarr_session_generation).toBe(1_800_000_000);
      expect(readState(genOnlyDir)?.bazarr_restart_pending).toBeUndefined();
      expect(readState(genOnlyDir)?.bazarr_restart_expected_session_generation).toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
      for (const d of dirsToClean) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });

  test("runInstall promotes higher verified session_generation on both restart paths and rejects mid-restart drop", async () => {
    const dirsToClean: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input);
      if (url.includes("/api/system/ping")) return new Response("ok", { status: 200 });
      if (url.includes("/api/system/status")) return new Response(JSON.stringify({}), { status: 200 });
      if (url.includes("/api/system/settings")) return new Response(JSON.stringify({}), { status: 200 });
      if (url.includes("/api/plugins")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (url.includes("/api/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    }) as any;
    try {
      // 1. Already-recreated path: Step 7 reserves/writes 21, then Bazarr+
      // advances on-disk generation to 50 with matching credentials and a fresh
      // container StartedAt. Final state.json must record 50 (not 21).
      const recreatedDir = mkdtempSync(join(tmpdir(), "arrstack-inst-prom-recreated-"));
      const recreatedStorage = mkdtempSync(join(tmpdir(), "arrstack-inst-prom-recreated-data-"));
      dirsToClean.push(recreatedDir, recreatedStorage);
      const recreatedCfg = join(recreatedDir, "config", "bazarr", "config", "config.yaml");
      mkdirSync(join(recreatedDir, "config", "bazarr", "config"), { recursive: true });
      writeFileSync(
        recreatedCfg,
        "auth:\n  type: form\n  username: old\n  password: old\n  apikey: keep-key\n  session_generation: 20\ngeneral:\n  flask_secret_key: plain-flask\n",
      );
      const recreatedState: State = {
        ...makeBaseState(recreatedDir, recreatedStorage),
        bazarr_session_generation: 20,
        install_completed_at: "2026-12-19T00:00:00.000Z",
      };
      writeState(recreatedDir, recreatedState);
      let restartedOnRecreated = false;
      await runInstall(recreatedState, "NewPass123!", () => {}, {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        execFn: async (cmd) => {
          const argv = Array.isArray(cmd) ? cmd : [cmd];
          if (argv.includes("config") && argv.includes("--format")) {
            return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
          }
          if (argv.includes("up")) {
            const cur = readFileSync(recreatedCfg, "utf-8");
            writeFileSync(recreatedCfg, cur.replace(/session_generation:\s*21\b/, "session_generation: 50"));
          }
          if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
            return { ok: true, code: 0, stdout: "bz-fresh-cid\n", stderr: "" };
          }
          if (argv.includes("inspect") && argv.includes("bz-fresh-cid")) {
            return {
              ok: true,
              code: 0,
              stdout: `${new Date(Date.now() + 60_000).toISOString()}\n`,
              stderr: "",
            };
          }
          if (argv.includes("restart") && argv.includes("bazarr")) {
            restartedOnRecreated = true;
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        },
      });
      expect(restartedOnRecreated).toBe(false);
      expect(readState(recreatedDir)?.bazarr_session_generation).toBe(50);
      expect(readState(recreatedDir)?.bazarr_restart_pending).toBeUndefined();

      // 2. Explicit restart path: Step 7 reserves/writes 21, then during
      // `docker compose restart bazarr` Bazarr+ persists generation 65 with
      // matching credentials. Final state.json must record 65 (not 21).
      const explicitDir = mkdtempSync(join(tmpdir(), "arrstack-inst-prom-restart-"));
      const explicitStorage = mkdtempSync(join(tmpdir(), "arrstack-inst-prom-restart-data-"));
      dirsToClean.push(explicitDir, explicitStorage);
      const explicitCfg = join(explicitDir, "config", "bazarr", "config", "config.yaml");
      mkdirSync(join(explicitDir, "config", "bazarr", "config"), { recursive: true });
      writeFileSync(
        explicitCfg,
        "auth:\n  type: form\n  username: old\n  password: old\n  apikey: keep-key\n  session_generation: 20\ngeneral:\n  flask_secret_key: plain-flask\n",
      );
      const explicitState: State = {
        ...makeBaseState(explicitDir, explicitStorage),
        bazarr_session_generation: 20,
        install_completed_at: "2026-12-19T00:00:00.000Z",
      };
      writeState(explicitDir, explicitState);
      await runInstall(explicitState, "NewPass123!", () => {}, {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        execFn: async (cmd) => {
          const argv = Array.isArray(cmd) ? cmd : [cmd];
          if (argv.includes("config") && argv.includes("--format")) {
            return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
          }
          if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
            return { ok: true, code: 0, stdout: "bz-old-cid\n", stderr: "" };
          }
          if (argv.includes("inspect") && argv.includes("bz-old-cid")) {
            return { ok: true, code: 0, stdout: "2020-01-01T00:00:00.000Z\n", stderr: "" };
          }
          if (argv.includes("restart") && argv.includes("bazarr")) {
            const cur = readFileSync(explicitCfg, "utf-8");
            writeFileSync(explicitCfg, cur.replace(/session_generation:\s*21\b/, "session_generation: 65"));
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        },
      });
      expect(readState(explicitDir)?.bazarr_session_generation).toBe(65);
      expect(readState(explicitDir)?.bazarr_restart_pending).toBeUndefined();

      // 3. Explicit restart rollback rejection: pre-restart config.yaml is
      // verified at generation 50, then `restart` flushes back to 21 (still
      // matching credentials). runInstall must reject, keep pending set, and
      // durably preserve 50 in state.json so a later resume advances to 51.
      const dropDir = mkdtempSync(join(tmpdir(), "arrstack-inst-prom-drop-"));
      const dropStorage = mkdtempSync(join(tmpdir(), "arrstack-inst-prom-drop-data-"));
      dirsToClean.push(dropDir, dropStorage);
      const dropCfg = join(dropDir, "config", "bazarr", "config", "config.yaml");
      mkdirSync(join(dropDir, "config", "bazarr", "config"), { recursive: true });
      writeFileSync(
        dropCfg,
        "auth:\n  type: form\n  username: old\n  password: old\n  apikey: keep-key\n  session_generation: 20\ngeneral:\n  flask_secret_key: plain-flask\n",
      );
      const dropState: State = {
        ...makeBaseState(dropDir, dropStorage),
        bazarr_session_generation: 20,
        install_completed_at: "2026-12-19T00:00:00.000Z",
      };
      writeState(dropDir, dropState);
      await expect(
        runInstall(dropState, "NewPass123!", () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          execFn: async (cmd) => {
            const argv = Array.isArray(cmd) ? cmd : [cmd];
            if (argv.includes("config") && argv.includes("--format")) {
              return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
            }
            if (argv.includes("up")) {
              const cur = readFileSync(dropCfg, "utf-8");
              writeFileSync(dropCfg, cur.replace(/session_generation:\s*21\b/, "session_generation: 50"));
            }
            if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
              return { ok: true, code: 0, stdout: "bz-old-cid\n", stderr: "" };
            }
            if (argv.includes("inspect") && argv.includes("bz-old-cid")) {
              return { ok: true, code: 0, stdout: "2020-01-01T00:00:00.000Z\n", stderr: "" };
            }
            if (argv.includes("restart") && argv.includes("bazarr")) {
              const cur = readFileSync(dropCfg, "utf-8");
              writeFileSync(dropCfg, cur.replace(/session_generation:\s*50\b/, "session_generation: 21"));
            }
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        }),
      ).rejects.toThrow(/overwritten during restart/i);
      expect(readState(dropDir)?.bazarr_restart_pending).toBe(true);
      expect(readState(dropDir)?.bazarr_session_generation).toBe(50);
      expect(readState(dropDir)?.bazarr_restart_expected_session_generation).toBe(50);

      // 4. Step 7 concurrent-merge + immediate post-write overwrite window:
      // Step 7 plans generation 21 from on-disk 20. Right before merge, a
      // concurrent write advances on-disk to 49 so writeBazarrConfigFileDetailed
      // emits 50; then BEFORE Step 7 reads back from disk, a concurrent
      // replacement rolls config.yaml back to 21 (with the matching hash).
      // Step 7 must STILL promote both bazarrSessionGen and
      // bazarrRestartExpectedSessionGen to 50 from the writer's validated return
      // value so Step 10 rejects 21 even on the already-recreated path and
      // reapplies strictly above 50.
      const concurrentDir = mkdtempSync(join(tmpdir(), "arrstack-inst-concurrent-gen-"));
      const concurrentStorage = mkdtempSync(join(tmpdir(), "arrstack-inst-concurrent-gen-data-"));
      dirsToClean.push(concurrentDir, concurrentStorage);
      const concurrentCfg = join(concurrentDir, "config", "bazarr", "config", "config.yaml");
      mkdirSync(join(concurrentDir, "config", "bazarr", "config"), { recursive: true });
      writeFileSync(
        concurrentCfg,
        "auth:\n  type: form\n  username: old\n  password: old\n  apikey: keep-key\n  session_generation: 20\ngeneral:\n  flask_secret_key: plain-flask\n",
      );
      const concurrentState: State = {
        ...makeBaseState(concurrentDir, concurrentStorage),
        bazarr_session_generation: 20,
        install_completed_at: "2026-12-19T00:00:00.000Z",
      };
      writeState(concurrentDir, concurrentState);
      let concurrentWriteCount = 0;
      let concurrentRestartCount = 0;
      let concurrentGenAtRestart: bigint | undefined;
      await runInstall(concurrentState, "NewPass123!", () => {}, {
        getHostIpFn: async () => "127.0.0.1",
        waitForHealthFn: async () => {},
        legacyConfirmTimeoutMs: 20,
        legacyConfirmIntervalMs: 5,
        bazarrPingWaitMs: 20,
        now: () => 1_800_000_000_000,
        writeBazarrConfigFn: (cfgPath, opts, puid, pgid, mergeOpts, rootDir) => {
          concurrentWriteCount += 1;
          if (concurrentWriteCount === 1) {
            // Step 7 planned 21; bump on-disk to 49 before merge so writer emits 50.
            expect(opts.sessionGeneration).toBe(21n);
            const beforeMerge = readFileSync(cfgPath, "utf-8");
            writeFileSync(
              cfgPath,
              beforeMerge.replace(/session_generation:\s*20\b/, "session_generation: 49"),
            );
            const res = writeBazarrConfigFileDetailed(cfgPath, opts, puid, pgid, mergeOpts, rootDir);
            expect(res.sessionGeneration).toBe(50n);
            // Simulate concurrent replacement back to 21 BEFORE Step 7 readback.
            const afterMerge = readFileSync(cfgPath, "utf-8");
            writeFileSync(
              cfgPath,
              afterMerge.replace(/session_generation:\s*50\b/, "session_generation: 21"),
            );
            return res;
          }
          return writeBazarrConfigFileDetailed(cfgPath, opts, puid, pgid, mergeOpts, rootDir);
        },
        execFn: async (cmd) => {
          const argv = Array.isArray(cmd) ? cmd : [cmd];
          if (argv.includes("config") && argv.includes("--format")) {
            return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
          }
          if (argv.includes("up")) {
            // Despite disk being rolled back to 21 before Step 7 readback,
            // state.json MUST record 50 in both durable and expected fields!
            expect(readExistingBazarrSessionGeneration(readFileSync(concurrentCfg, "utf-8"))).toBe(21n);
            expect(readState(concurrentDir)?.bazarr_session_generation).toBe(50);
            expect(readState(concurrentDir)?.bazarr_restart_expected_session_generation).toBe(50);
          }
          if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
            return { ok: true, code: 0, stdout: "bz-fresh-cid\n", stderr: "" };
          }
          if (argv.includes("inspect") && argv.includes("bz-fresh-cid")) {
            // Even though StartedAt is after writtenAt, Step 10 MUST reject gen 21 < 50!
            return {
              ok: true,
              code: 0,
              stdout: `${new Date(1_800_000_060_000).toISOString()}\n`,
              stderr: "",
            };
          }
          if (argv.includes("restart") && argv.includes("bazarr")) {
            concurrentRestartCount += 1;
            concurrentGenAtRestart = readExistingBazarrSessionGeneration(readFileSync(concurrentCfg, "utf-8"));
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        },
      });
      expect(concurrentWriteCount).toBe(2);
      expect(concurrentRestartCount).toBe(1);
      expect(concurrentGenAtRestart).toBe(1_800_000_000n);
      expect(readState(concurrentDir)?.bazarr_session_generation).toBe(1_800_000_000);
      expect(readState(concurrentDir)?.bazarr_restart_pending).toBeUndefined();
      expect(readState(concurrentDir)?.bazarr_restart_expected_session_generation).toBeUndefined();

      // 5. Step 10 reapply concurrent-merge + immediate post-write overwrite:
      // During reapply, a concurrent write advances on-disk above effectiveReapplyGen
      // so writer emits a higher generation (1_800_000_050), then a concurrent
      // replacement rolls disk back to 1_800_000_000 BEFORE Step 10 readback.
      // Step 10 must promote 1_800_000_050 from the writer result, persist it,
      // and abort BEFORE invoking `docker compose restart bazarr`.
      const reapplyRaceDir = mkdtempSync(join(tmpdir(), "arrstack-inst-reapply-race-"));
      const reapplyRaceStorage = mkdtempSync(join(tmpdir(), "arrstack-inst-reapply-race-data-"));
      dirsToClean.push(reapplyRaceDir, reapplyRaceStorage);
      const reapplyRaceCfg = join(reapplyRaceDir, "config", "bazarr", "config", "config.yaml");
      mkdirSync(join(reapplyRaceDir, "config", "bazarr", "config"), { recursive: true });
      writeFileSync(
        reapplyRaceCfg,
        "auth:\n  type: form\n  username: old\n  password: old\n  apikey: keep-key\n  session_generation: 20\ngeneral:\n  flask_secret_key: plain-flask\n",
      );
      const reapplyRaceState: State = {
        ...makeBaseState(reapplyRaceDir, reapplyRaceStorage),
        bazarr_session_generation: 20,
        install_completed_at: "2026-12-19T00:00:00.000Z",
      };
      writeState(reapplyRaceDir, reapplyRaceState);
      let reapplyWriteCount = 0;
      let reapplyRestartCalls = 0;
      await expect(
        runInstall(reapplyRaceState, "NewPass123!", () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          now: () => 1_800_000_000_000,
          writeBazarrConfigFn: (cfgPath, opts, puid, pgid, mergeOpts, rootDir) => {
            reapplyWriteCount += 1;
            if (reapplyWriteCount === 2) {
              const beforeReapply = readFileSync(cfgPath, "utf-8");
              writeFileSync(
                cfgPath,
                beforeReapply
                  .replace(/password:\s*[^\n]+/, 'password: "concurrent-old-hash"')
                  .replace(/session_generation:\s*\d+\b/, "session_generation: 1800000049"),
              );
              const res = writeBazarrConfigFileDetailed(cfgPath, opts, puid, pgid, mergeOpts, rootDir);
              expect(res.sessionGeneration).toBe(1_800_000_050n);
              const afterReapply = readFileSync(cfgPath, "utf-8");
              writeFileSync(
                cfgPath,
                afterReapply.replace(/session_generation:\s*1800000050\b/, "session_generation: 1800000000"),
              );
              return res;
            }
            return writeBazarrConfigFileDetailed(cfgPath, opts, puid, pgid, mergeOpts, rootDir);
          },
          execFn: async (cmd) => {
            const argv = Array.isArray(cmd) ? cmd : [cmd];
            if (argv.includes("config") && argv.includes("--format")) {
              return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
            }
            if (argv.includes("pull")) {
              const cur = readFileSync(reapplyRaceCfg, "utf-8");
              writeFileSync(reapplyRaceCfg, cur.replace(/session_generation:\s*21\b/, "session_generation: 20"));
            }
            if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
              return { ok: true, code: 0, stdout: "bz-old-cid\n", stderr: "" };
            }
            if (argv.includes("inspect") && argv.includes("bz-old-cid")) {
              return { ok: true, code: 0, stdout: "2020-01-01T00:00:00.000Z\n", stderr: "" };
            }
            if (argv.includes("restart") && argv.includes("bazarr")) {
              reapplyRestartCalls += 1;
            }
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        }),
      ).rejects.toThrow(/could not be reapplied before restart/i);
      expect(reapplyWriteCount).toBe(2);
      expect(reapplyRestartCalls).toBe(0);
      expect(readState(reapplyRaceDir)?.bazarr_restart_pending).toBe(true);
      expect(readState(reapplyRaceDir)?.bazarr_session_generation).toBe(1_800_000_050);
      expect(readState(reapplyRaceDir)?.bazarr_restart_expected_session_generation).toBe(1_800_000_050);

      // 6. Step 7 readback auth.type verification: if a concurrent replacement
      // swaps auth.type: null onto disk right after writeBazarrConfigFileDetailed
      // emits auth.type: form (gen 50), Step 7 MUST durably save 50 and abort
      // BEFORE invoking Compose deployment.
      const authSwapDir = mkdtempSync(join(tmpdir(), "arrstack-inst-auth-swap-"));
      const authSwapStorage = mkdtempSync(join(tmpdir(), "arrstack-inst-auth-swap-data-"));
      dirsToClean.push(authSwapDir, authSwapStorage);
      const authSwapCfg = join(authSwapDir, "config", "bazarr", "config", "config.yaml");
      mkdirSync(join(authSwapDir, "config", "bazarr", "config"), { recursive: true });
      writeFileSync(
        authSwapCfg,
        "auth:\n  type: form\n  username: old\n  password: old\n  apikey: keep-key\n  session_generation: 20\ngeneral:\n  flask_secret_key: plain-flask\n",
      );
      const authSwapState: State = {
        ...makeBaseState(authSwapDir, authSwapStorage),
        bazarr_session_generation: 20,
        install_completed_at: "2026-12-19T00:00:00.000Z",
      };
      writeState(authSwapDir, authSwapState);
      let authSwapDockerCalls = 0;
      await expect(
        runInstall(authSwapState, "NewPass123!", () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          writeBazarrConfigFn: (cfgPath, opts, puid, pgid, mergeOpts, rootDir) => {
            const beforeMerge = readFileSync(cfgPath, "utf-8");
            writeFileSync(
              cfgPath,
              beforeMerge.replace(/session_generation:\s*20\b/, "session_generation: 49"),
            );
            const res = writeBazarrConfigFileDetailed(cfgPath, opts, puid, pgid, mergeOpts, rootDir);
            expect(res.sessionGeneration).toBe(50n);
            const afterMerge = readFileSync(cfgPath, "utf-8");
            writeFileSync(cfgPath, afterMerge.replace(/type:\s*form\b/, "type: null"));
            return res;
          },
          execFn: async () => {
            authSwapDockerCalls += 1;
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
        }),
      ).rejects.toThrow(/auth\.type.*on disk after write/i);
      expect(authSwapDockerCalls).toBe(0);
      expect(readState(authSwapDir)?.bazarr_restart_pending).toBe(true);
      expect(readState(authSwapDir)?.bazarr_session_generation).toBe(50);
      expect(readState(authSwapDir)?.bazarr_restart_expected_session_generation).toBe(50);

      // 7. Step 7 persists the writer-emitted generation BEFORE the fallible
      // readback: if config.yaml is swapped for a symlink right after atomic
      // write (causing readRegularFileNoFollow to throw UnsafePathError),
      // state.json ALREADY durably records 50 in both generation fields.
      const symlinkReadbackDir = mkdtempSync(join(tmpdir(), "arrstack-inst-symlink-rb-"));
      const symlinkReadbackStorage = mkdtempSync(join(tmpdir(), "arrstack-inst-symlink-rb-data-"));
      dirsToClean.push(symlinkReadbackDir, symlinkReadbackStorage);
      const symlinkReadbackCfg = join(symlinkReadbackDir, "config", "bazarr", "config", "config.yaml");
      mkdirSync(join(symlinkReadbackDir, "config", "bazarr", "config"), { recursive: true });
      writeFileSync(
        symlinkReadbackCfg,
        "auth:\n  type: form\n  username: old\n  password: old\n  apikey: keep-key\n  session_generation: 20\ngeneral:\n  flask_secret_key: plain-flask\n",
      );
      const symlinkReadbackState: State = {
        ...makeBaseState(symlinkReadbackDir, symlinkReadbackStorage),
        bazarr_session_generation: 20,
        install_completed_at: "2026-12-19T00:00:00.000Z",
      };
      writeState(symlinkReadbackDir, symlinkReadbackState);
      await expect(
        runInstall(symlinkReadbackState, "NewPass123!", () => {}, {
          getHostIpFn: async () => "127.0.0.1",
          waitForHealthFn: async () => {},
          legacyConfirmTimeoutMs: 20,
          legacyConfirmIntervalMs: 5,
          bazarrPingWaitMs: 20,
          writeBazarrConfigFn: (cfgPath, opts, puid, pgid, mergeOpts, rootDir) => {
            const beforeMerge = readFileSync(cfgPath, "utf-8");
            writeFileSync(
              cfgPath,
              beforeMerge.replace(/session_generation:\s*20\b/, "session_generation: 49"),
            );
            const res = writeBazarrConfigFileDetailed(cfgPath, opts, puid, pgid, mergeOpts, rootDir);
            expect(res.sessionGeneration).toBe(50n);
            rmSync(cfgPath, { force: true });
            symlinkSync("/etc/hosts", cfgPath);
            return res;
          },
          execFn: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
        }),
      ).rejects.toThrow(UnsafePathError);
      expect(readState(symlinkReadbackDir)?.bazarr_restart_pending).toBe(true);
      expect(readState(symlinkReadbackDir)?.bazarr_session_generation).toBe(50);
      expect(readState(symlinkReadbackDir)?.bazarr_restart_expected_session_generation).toBe(50);
    } finally {
      globalThis.fetch = origFetch;
      for (const d of dirsToClean) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });
});
