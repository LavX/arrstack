import { test, expect, afterEach } from "bun:test";
import { createServer } from "node:net";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runUpdate, type UpdateDeps } from "../../src/usecase/update.js";
import { bazarrPbkdf2Hash } from "../../src/auth/hash.js";
import { writeState, readState, readStateOrExplain, writeAdminCredentials } from "../../src/state/store.js";
import { UnsafePathError } from "../../src/lib/fs.js";
import type { State } from "../../src/state/schema.js";

const VALID_STATE: State = {
  schema_version: 1,
  installer_version: "0.1.0",
  install_dir: "/opt/arrstack",
  storage_root: "/data",
  extra_paths: [],
  admin: { username: "admin" },
  services_enabled: ["sonarr"],
  gpu: { vendor: "none" },
  remote_access: { mode: "none" },
  local_dns: { enabled: false, tld: "local", install_dnsmasq: true },
  vpn: { enabled: false },
  timezone: "Europe/London",
  puid: 1000,
  pgid: 1000,
  subtitle_languages: ["en"],
  api_keys: {},
};

let created: string[] = [];

function makeInstallDir(withCompose = true, withState = true): string {
  const dir = mkdtempSync(join(tmpdir(), "arrstack-update-test-"));
  created.push(dir);
  if (withCompose) writeFileSync(join(dir, "docker-compose.yml"), "services: {}\n");
  if (withState) writeState(dir, { ...VALID_STATE, install_dir: dir });
  return dir;
}

function seedBazarrConfig(dir: string, content = "auth:\n  type: form\n"): void {
  const cfgDir = join(dir, "config", "bazarr", "config");
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(cfgDir, "config.yaml"), content);
}

afterEach(() => {
  for (const d of created) rmSync(d, { recursive: true, force: true });
  created = [];
});

interface Call {
  argv: string[];
}

async function silently<T>(fn: () => Promise<T>): Promise<T> {
  const origLog = console.log;
  const origWrite = process.stdout.write.bind(process.stdout);
  console.log = () => {};
  process.stdout.write = () => true;
  try {
    return await fn();
  } finally {
    console.log = origLog;
    process.stdout.write = origWrite;
  }
}

function makeDeps(overrides: Partial<UpdateDeps> = {}): { deps: UpdateDeps; calls: Call[]; pruneCalled: { value: boolean } } {
  const calls: Call[] = [];
  const pruneCalled = { value: false };
  const deps: UpdateDeps = {
    runStreaming: async (argv, onLine) => {
      calls.push({ argv });
      onLine("mock output line");
      return { ok: true, code: 0 };
    },
    captureImages: async () => new Map([["sonarr", "sha256:aaaaaaaaaaaaaaaa"]]),
    pruneImages: async () => {
      pruneCalled.value = true;
      return { ok: true, message: "Total reclaimed space: 0B" };
    },
    checkHealth: async () => true,
    seedArrAdmin: async () => "exists",
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
    legacyConfirmTimeoutMs: 20,
    legacyConfirmIntervalMs: 5,
    now: Date.now,
    ...overrides,
  };
  return { deps, calls, pruneCalled };
}

test("runUpdate writes update.log with ISO-8601 timestamps", async () => {
  const dir = makeInstallDir();
  const { deps } = makeDeps();

  await silently(() => runUpdate(dir, deps));

  const logPath = join(dir, "update.log");
  expect(existsSync(logPath)).toBe(true);
  const contents = readFileSync(logPath, "utf-8");
  const lines = contents.trim().split("\n");
  expect(lines.length).toBeGreaterThan(0);
  const iso8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /;
  for (const line of lines) {
    expect(line).toMatch(iso8601);
  }

  const mode = statSync(logPath).mode & 0o777;
  expect(mode & 0o644).toBe(0o644);
});

test("runUpdate runs build, pull --ignore-buildable, up -d --remove-orphans, and prune in order", async () => {
  const dir = makeInstallDir();
  const { deps, calls, pruneCalled } = makeDeps();

  await silently(() => runUpdate(dir, deps));

  expect(calls.length).toBe(3);
  expect(calls[0].argv.slice(0, 3)).toEqual(["docker", "compose", "-f"]);
  expect(calls[0].argv.slice(-2)).toEqual(["build", "--pull"]);
  expect(calls[1].argv.slice(-2)).toEqual(["pull", "--ignore-buildable"]);
  expect(calls[2].argv.slice(-3)).toEqual(["up", "-d", "--remove-orphans"]);

  expect(pruneCalled.value).toBe(true);
});

test("runUpdate fails fast when compose file missing", async () => {
  const dir = makeInstallDir(false, false);
  const { deps } = makeDeps();

  await expect(runUpdate(dir, deps)).rejects.toThrow(/no arrstack install found/);
});

test("runUpdate does not fail when image prune fails", async () => {
  const dir = makeInstallDir();
  const { deps } = makeDeps({
    pruneImages: async () => ({ ok: false, message: "docker daemon busy" }),
  });

  await silently(() => runUpdate(dir, deps));

  const contents = readFileSync(join(dir, "update.log"), "utf-8");
  expect(contents).toContain("image prune failed");
});

test("runUpdate logs warning and continues when a service health check fails", async () => {
  const dir = makeInstallDir();
  const { deps } = makeDeps({ checkHealth: async () => false });

  await silently(() => runUpdate(dir, deps));

  const contents = readFileSync(join(dir, "update.log"), "utf-8");
  expect(contents).toContain("did not become healthy");
});

test("runUpdate injects the deunhealth sidecar into an existing VPN install's compose", async () => {
  // Simulates a v1.1.0 VPN install whose state.json predates the reboot fix:
  // services_enabled has qbittorrent + gluetun but no deunhealth. `arrstack
  // update` must add the watcher so existing users get the fix without a fresh
  // install. mullvad + a real key means resolveVpnWireguardKey makes no API call.
  const dir = makeInstallDir(true, false);
  writeState(dir, {
    ...VALID_STATE,
    install_dir: dir,
    services_enabled: ["gluetun", "qbittorrent", "sonarr"],
    vpn: {
      enabled: true,
      provider: "mullvad",
      type: "wireguard",
      private_key: "KEY==",
      addresses: "10.0.0.2/32",
    },
  });
  const { deps } = makeDeps();

  await silently(() => runUpdate(dir, deps));

  const compose = readFileSync(join(dir, "docker-compose.yml"), "utf-8");
  expect(compose).toContain("deunhealth:");
  expect(compose).toContain("deunhealth.restart.on.unhealthy=true");
  const logTxt = readFileSync(join(dir, "update.log"), "utf-8");
  expect(logTxt).toContain("adding deunhealth sidecar");
  // state.json must be updated too, so doctor can verify the sidecar and a
  // later update doesn't re-add/re-log it (compose/state drift).
  expect(readState(dir)?.services_enabled).toContain("deunhealth");
});

test("runUpdate does not re-add deunhealth when it's already in services_enabled", async () => {
  const dir = makeInstallDir(true, false);
  writeState(dir, {
    ...VALID_STATE,
    install_dir: dir,
    services_enabled: ["gluetun", "qbittorrent", "deunhealth"],
    vpn: { enabled: true, provider: "mullvad", type: "wireguard", private_key: "K==", addresses: "10.0.0.2/32" },
  });
  const { deps } = makeDeps();

  await silently(() => runUpdate(dir, deps));

  const logTxt = readFileSync(join(dir, "update.log"), "utf-8");
  expect(logTxt).not.toContain("adding deunhealth sidecar");
});

test("runUpdate attempts the Bazarr Provider Hub wiring when bazarr is enabled", async () => {
  const dir = makeInstallDir(true, false);
  seedBazarrConfig(dir);
  writeState(dir, { ...VALID_STATE, install_dir: dir, services_enabled: ["sonarr", "bazarr", "flaresolverr"] });
  const origFetch = globalThis.fetch;
  // Fake a reachable-but-empty Provider Hub so the wiring runs fast instead of
  // backing off (withRetry) against an unreachable Bazarr+.
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    const { deps } = makeDeps();
    await silently(() => runUpdate(dir, deps));
  } finally {
    globalThis.fetch = origFetch;
  }
  const logTxt = readFileSync(join(dir, "update.log"), "utf-8");
  expect(logTxt.toLowerCase()).toContain("provider hub");
  const compose = readFileSync(join(dir, "docker-compose.yml"), "utf-8");
  expect(compose).toContain("FLARESOLVERR_URL=http://flaresolverr:8191/v1");
});

test("runUpdate prunes retired Bazarr+ sidecars (ai-subtitle-translator, opensubtitles-scraper) from state and compose", async () => {
  const dir = makeInstallDir(true, false);
  seedBazarrConfig(dir);
  writeState(dir, {
    ...VALID_STATE,
    install_dir: dir,
    services_enabled: ["sonarr", "bazarr", "flaresolverr", "ai-subtitle-translator", "opensubtitles-scraper"],
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    const { deps } = makeDeps();
    await silently(() => runUpdate(dir, deps));
  } finally {
    globalThis.fetch = origFetch;
  }
  const compose = readFileSync(join(dir, "docker-compose.yml"), "utf-8");
  expect(compose).not.toContain("ai-subtitle-translator");
  expect(compose).not.toContain("opensubtitles-scraper");
  const persisted = readState(dir);
  expect(persisted?.services_enabled).not.toContain("ai-subtitle-translator");
  expect(persisted?.services_enabled).not.toContain("opensubtitles-scraper");
});

test("runUpdate syncs bazarr-docker-proxy with state.bazarr_managed_containers", async () => {
  const dir = makeInstallDir(true, false);
  seedBazarrConfig(dir);
  writeState(dir, {
    ...VALID_STATE,
    install_dir: dir,
    services_enabled: ["sonarr", "bazarr", "flaresolverr"],
    bazarr_managed_containers: true,
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    const { deps } = makeDeps();
    await silently(() => runUpdate(dir, deps));
  } finally {
    globalThis.fetch = origFetch;
  }
  const compose = readFileSync(join(dir, "docker-compose.yml"), "utf-8");
  expect(compose).toContain("bazarr-docker-proxy:");
  expect(compose).toContain("bazarr_docker_api:");
  expect(compose).toContain("BAZARR_MANAGED_CONTAINERS=true");
  expect(compose).toContain("DOCKER_HOST=tcp://bazarr-docker-proxy:2375");
  expect(readState(dir)?.services_enabled).toContain("bazarr-docker-proxy");
});

test("runUpdate removes bazarr-docker-proxy when bazarr_managed_containers flips to false (OCI revocation)", async () => {
  const dir = makeInstallDir(true, false);
  seedBazarrConfig(dir);
  writeState(dir, {
    ...VALID_STATE,
    install_dir: dir,
    services_enabled: ["sonarr", "bazarr", "flaresolverr", "bazarr-docker-proxy"],
    bazarr_managed_containers: false,
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    const { deps } = makeDeps();
    await silently(() => runUpdate(dir, deps));
  } finally {
    globalThis.fetch = origFetch;
  }
  const compose = readFileSync(join(dir, "docker-compose.yml"), "utf-8");
  expect(compose).not.toContain("bazarr-docker-proxy:");
  expect(compose).not.toContain("bazarr_docker_api:");
  expect(compose).not.toContain("BAZARR_MANAGED_CONTAINERS");
  expect(readState(dir)?.services_enabled).not.toContain("bazarr-docker-proxy");
});

test("runUpdate rolls back docker-compose.yml and unlinks newly-created Caddyfile if compose up fails", async () => {
  const dir = makeInstallDir(true, false);
  seedBazarrConfig(dir);
  writeFileSync(join(dir, "docker-compose.yml"), "# original-compose\n");
  // Caddyfile intentionally absent prior to update.
  writeState(dir, {
    ...VALID_STATE,
    install_dir: dir,
    services_enabled: ["sonarr", "bazarr", "ai-subtitle-translator"],
  });
  const { deps } = makeDeps({
    runStreaming: async (argv) => {
      if (argv.includes("up")) return { ok: false, code: 1 };
      return { ok: true, code: 0 };
    },
  });

  await expect(silently(() => runUpdate(dir, deps))).rejects.toThrow(/docker compose up failed/);
  expect(readFileSync(join(dir, "docker-compose.yml"), "utf-8")).toBe("# original-compose\n");
  expect(existsSync(join(dir, "Caddyfile"))).toBe(false);
  expect(readState(dir)?.services_enabled).toContain("ai-subtitle-translator");
});

test("runUpdate captures a user-rotated plaintext Bazarr API key before deploy even if boot encrypts config.yaml", async () => {
  const dir = makeInstallDir(true, false);
  const bzCfgDir = join(dir, "config", "bazarr", "config");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(bzCfgDir, { recursive: true });
  const bzCfgPath = join(bzCfgDir, "config.yaml");
  writeFileSync(bzCfgPath, "auth:\n  type: form\n  apikey: rotated-live-key\n");
  writeState(dir, {
    ...VALID_STATE,
    install_dir: dir,
    services_enabled: ["bazarr", "flaresolverr"],
    api_keys: { bazarr: "stale-state-key" },
  });
  let seenKey = "";
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const u = String(url);
    seenKey = init?.headers?.["X-API-KEY"] ?? seenKey;
    if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    const { deps } = makeDeps({
      runStreaming: async (argv) => {
        // Simulate Bazarr+ 2.8+ encrypting auth.apikey on first boot during `compose up`.
        if (argv.includes("up")) {
          writeFileSync(bzCfgPath, "auth:\n  type: form\n  apikey: enc:v1:boot-encrypted-ciphertext\n");
        }
        return { ok: true, code: 0 };
      },
    });
    await silently(() => runUpdate(dir, deps));
  } finally {
    globalThis.fetch = origFetch;
  }
  expect(seenKey).toBe("rotated-live-key");
  expect(readState(dir)?.api_keys["bazarr"]).toBe("rotated-live-key");
});

test("runUpdate decrypts a Fernet-encrypted UI-rotated Bazarr API key from config.yaml", async () => {
  const dir = makeInstallDir(true, false);
  const bzCfgDir = join(dir, "config", "bazarr", "config");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(bzCfgDir, { recursive: true });
  const fernetToken =
    "enc:v1:gAAAAABrJ9ltT3o92aJaZZGmYy3LlkC2EXw1ax78e7CKVBNos8Rx8IXgpHskrnESgygna_2Cto3UCmLcASv17UkNTKIOwdgNBXAaA389N_0dZMlw041nxPk=";
  writeFileSync(
    join(bzCfgDir, "config.yaml"),
    `auth:\n  type: form\n  apikey: ${fernetToken}\ngeneral:\n  secrets_encryption_key: test-master-key-for-bazarr-283\n`,
  );
  writeState(dir, {
    ...VALID_STATE,
    install_dir: dir,
    services_enabled: ["bazarr", "flaresolverr"],
    api_keys: { bazarr: "stale-state-key" },
  });
  let seenKey = "";
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const u = String(url);
    seenKey = init?.headers?.["X-API-KEY"] ?? seenKey;
    if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    const { deps } = makeDeps();
    await silently(() => runUpdate(dir, deps));
  } finally {
    globalThis.fetch = origFetch;
  }
  expect(seenKey).toBe("user-rotated-api-key-9876543210");
  expect(readState(dir)?.api_keys["bazarr"]).toBe("user-rotated-api-key-9876543210");
});

test("runUpdate confirms legacy ai-subtitle-translator stopped ONLY with verified container ownership and persists retry pending flag", async () => {
  const token = "abcdef0123456789abcdef0123456789";

  // Case 1: container owned by this Compose project existed before up and was removed -> confirms and clears flag.
  const ownedDir = makeInstallDir(true, false);
  seedBazarrConfig(ownedDir);
  writeState(ownedDir, {
    ...VALID_STATE,
    install_dir: ownedDir,
    services_enabled: ["sonarr", "bazarr", "flaresolverr", "ai-subtitle-translator"],
    api_keys: { bazarr: "BZKEY" },
  });
  let upRan = false;
  let confirmedOwned = "";
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const u = String(url);
    if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    if (u.endsWith("/api/system/announcements")) {
      return new Response(
        JSON.stringify({ data: [{ text: "AI translation is paused", action: "confirm_legacy_translator_stopped", action_token: token }] }),
        { status: 200 },
      );
    }
    if (u.endsWith("/api/system/announcements/legacy-translator-stopped")) {
      confirmedOwned = String(init.body ?? "");
      return new Response(null, { status: 204 });
    }
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    const { deps } = makeDeps({
      runStreaming: async (argv) => {
        if (argv.includes("up")) upRan = true;
        return { ok: true, code: 0 };
      },
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv[1] === "ps" && argv.includes("label=com.docker.compose.service=ai-subtitle-translator") && !upRan) {
          return {
            ok: true,
            code: 0,
            stdout: `ctr-legacy-1\tarrstack\tai-subtitle-translator\t${ownedDir}\n`,
            stderr: "",
          };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await silently(() => runUpdate(ownedDir, deps));
  } finally {
    globalThis.fetch = origFetch;
  }
  expect(confirmedOwned).toBe(`notice=${token}`);
  expect(readState(ownedDir)?.bazarr_legacy_translator_confirm_pending).toBeUndefined();

  // Case 2: stale state.json & compose YAML mention ai-subtitle-translator, but NO owned container existed -> does NOT confirm.
  const staleDir = makeInstallDir(true, false);
  seedBazarrConfig(staleDir);
  writeFileSync(join(staleDir, "docker-compose.yml"), "services:\n  ai-subtitle-translator:\n    image: old\n");
  writeState(staleDir, {
    ...VALID_STATE,
    install_dir: staleDir,
    services_enabled: ["sonarr", "bazarr", "flaresolverr", "ai-subtitle-translator"],
    api_keys: { bazarr: "BZKEY" },
  });
  let confirmedStale = false;
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    if (u.endsWith("/api/system/announcements")) {
      return new Response(
        JSON.stringify({ data: [{ text: "AI translation is paused", action: "confirm_legacy_translator_stopped", action_token: token }] }),
        { status: 200 },
      );
    }
    if (u.endsWith("/api/system/announcements/legacy-translator-stopped")) {
      confirmedStale = true;
      return new Response(null, { status: 204 });
    }
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    const { deps } = makeDeps();
    await silently(() => runUpdate(staleDir, deps));
  } finally {
    globalThis.fetch = origFetch;
  }
  expect(confirmedStale).toBe(false);
  expect(readState(staleDir)?.bazarr_legacy_translator_confirm_pending).toBeUndefined();
  expect(readFileSync(join(staleDir, "update.log"), "utf-8")).toContain(
    "sidecar not managed by this arrstack compose",
  );

  // Case 3: first confirm attempt fails (HTTP 500) -> pending flag persists and second run confirms + clears it.
  const retryDir = makeInstallDir(true, false);
  seedBazarrConfig(retryDir);
  writeState(retryDir, {
    ...VALID_STATE,
    install_dir: retryDir,
    services_enabled: ["sonarr", "bazarr", "flaresolverr", "ai-subtitle-translator"],
    api_keys: { bazarr: "BZKEY" },
  });
  let retryUpRan = false;
  let confirmAttempts = 0;
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    if (u.endsWith("/api/system/announcements")) {
      return new Response(
        JSON.stringify({ data: [{ text: "AI translation is paused", action: "confirm_legacy_translator_stopped", action_token: token }] }),
        { status: 200 },
      );
    }
    if (u.endsWith("/api/system/announcements/legacy-translator-stopped")) {
      confirmAttempts += 1;
      return confirmAttempts === 1
        ? new Response("temporary error", { status: 500 })
        : new Response(null, { status: 204 });
    }
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    const { deps: deps1 } = makeDeps({
      runStreaming: async (argv) => {
        if (argv.includes("up")) retryUpRan = true;
        return { ok: true, code: 0 };
      },
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv[1] === "ps" && argv.includes("label=com.docker.compose.service=ai-subtitle-translator") && !retryUpRan) {
          return {
            ok: true,
            code: 0,
            stdout: `ctr-retry-1\tarrstack\tai-subtitle-translator\t${retryDir}\n`,
            stderr: "",
          };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await silently(() => runUpdate(retryDir, deps1));
    expect(readState(retryDir)?.bazarr_legacy_translator_confirm_pending).toBe(true);

    // Second run has NO legacy container left, yet retries via persisted flag and clears it!
    const { deps: deps2 } = makeDeps();
    await silently(() => runUpdate(retryDir, deps2));
    expect(confirmAttempts).toBe(2);
    expect(readState(retryDir)?.bazarr_legacy_translator_confirm_pending).toBeUndefined();
    expect(readState(retryDir)?.bazarr_legacy_translator_removed_at).toBeUndefined();
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("runUpdate clears pending flag on 'none' only when Bazarr StartedAt is after removal (keeps it if earlier) and persists bazarr_providers_provisioned", async () => {
  const dir = makeInstallDir(true, false);
  seedBazarrConfig(dir);
  writeState(dir, {
    ...VALID_STATE,
    install_dir: dir,
    services_enabled: ["bazarr", "flaresolverr", "ai-subtitle-translator"],
    api_keys: { bazarr: "BZKEY" },
    install_completed_at: "2026-12-19T00:00:00.000Z",
  });

  const origFetch = globalThis.fetch;
  let hubMutations = 0;
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const u = String(url);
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
      // addic7ed was removed before upgrading (absent row) while state lacks bazarr_providers_provisioned.
      return new Response(
        JSON.stringify({ data: [{ provider_id: "opensubtitles", state: "active", enabled: true }] }),
        { status: 200 },
      );
    }
    if (u.endsWith("/api/system/announcements")) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    if (init.method === "POST" || init.method === "PATCH") hubMutations += 1;
    return new Response("{}", { status: 200 });
  }) as any;

  try {
    const fixedNow = Date.parse("2026-12-20T12:00:00.000Z");
    let upRan = false;
    // Pass 1: StartedAt BEFORE removal -> pending flag and removed_at MUST stay persisted; addic7ed NOT reinstalled.
    const { deps: depsBefore } = makeDeps({
      now: () => fixedNow,
      runStreaming: async (argv) => {
        if (argv.includes("up")) upRan = true;
        return { ok: true, code: 0 };
      },
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv[1] === "ps" && argv.includes("label=com.docker.compose.service=ai-subtitle-translator") && !upRan) {
          return { ok: true, code: 0, stdout: `ctr-1\tarrstack\tai-subtitle-translator\t${dir}\n`, stderr: "" };
        }
        if (argv.includes("ps") && argv.includes("bazarr")) {
          return { ok: true, code: 0, stdout: "bz-cid\n", stderr: "" };
        }
        if (argv[1] === "inspect") {
          return { ok: true, code: 0, stdout: "2026-12-20T11:50:00.000Z\n", stderr: "" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await silently(() => runUpdate(dir, depsBefore));
    const st1 = readState(dir)!;
    expect(hubMutations).toBe(0);
    expect(st1.bazarr_providers_provisioned).toContain("addic7ed");
    expect(st1.bazarr_legacy_translator_confirm_pending).toBe(true);
    expect(st1.bazarr_legacy_translator_removed_at).toBe("2026-12-20T12:00:00.000Z");

    // Pass 2: StartedAt AFTER removal -> clean "none" clears BOTH pending flag and removed_at.
    const { deps: depsAfter } = makeDeps({
      now: () => fixedNow + 60_000,
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv.includes("ps") && argv.includes("bazarr")) {
          return { ok: true, code: 0, stdout: "bz-cid\n", stderr: "" };
        }
        if (argv[1] === "inspect") {
          return { ok: true, code: 0, stdout: "2026-12-20T12:00:05.000Z\n", stderr: "" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await silently(() => runUpdate(dir, depsAfter));
    const st2 = readState(dir)!;
    expect(st2.bazarr_legacy_translator_confirm_pending).toBeUndefined();
    expect(st2.bazarr_legacy_translator_removed_at).toBeUndefined();
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("runUpdate persists verified legacy removal evidence even when docker compose up fails partially after removing the orphan", async () => {
  const dir = makeInstallDir(true, false);
  seedBazarrConfig(dir);
  writeFileSync(join(dir, "docker-compose.yml"), "# prior-compose\n");
  writeState(dir, {
    ...VALID_STATE,
    install_dir: dir,
    services_enabled: ["sonarr", "bazarr", "ai-subtitle-translator"],
    api_keys: { bazarr: "BZKEY" },
  });

  const fixedNow = Date.parse("2026-12-20T12:00:00.000Z");
  let upAttempted = false;
  const { deps } = makeDeps({
    now: () => fixedNow,
    runStreaming: async (argv) => {
      if (argv.includes("up")) {
        upAttempted = true;
        return { ok: false, code: 1 };
      }
      return { ok: true, code: 0 };
    },
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      // Before `up`, the owned legacy container existed; during `up`, Compose removed it before failing.
      if (argv[1] === "ps" && argv.includes("label=com.docker.compose.service=ai-subtitle-translator") && !upAttempted) {
        return { ok: true, code: 0, stdout: `orphan-1\tarrstack\tai-subtitle-translator\t${dir}\n`, stderr: "" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });

  await expect(silently(() => runUpdate(dir, deps))).rejects.toThrow(/docker compose up failed/);
  // Compose rolled back and services_enabled stayed un-migrated, YET verified removal evidence persisted!
  expect(readFileSync(join(dir, "docker-compose.yml"), "utf-8")).toBe("# prior-compose\n");
  const st = readState(dir)!;
  expect(st.services_enabled).toContain("ai-subtitle-translator");
  expect(st.bazarr_legacy_translator_confirm_pending).toBe(true);
  expect(st.bazarr_legacy_translator_removed_at).toBe("2026-12-20T12:00:00.000Z");
});

test("readState normalizes malformed bazarr_legacy_translator_removed_at to undefined while preserving pending flag, and delayed removal stamps post-verification time", async () => {
  const dir = makeInstallDir(true, false);
  seedBazarrConfig(dir);
  // Every malformed or non-ISO timestamp (including strings Date.parse accepts
  // like "0", "2025", "1/1/1970") must normalize to undefined while preserving pending=true.
  for (const badTs of ["not-a-valid-timestamp", "0", "2025", "1/1/1970"]) {
    const rawState = {
      ...VALID_STATE,
      install_dir: dir,
      services_enabled: ["bazarr", "ai-subtitle-translator"],
      api_keys: { bazarr: "BZKEY" },
      bazarr_legacy_translator_confirm_pending: true,
      bazarr_legacy_translator_removed_at: badTs,
    };
    writeFileSync(join(dir, "state.json"), JSON.stringify(rawState, null, 2));

    const loaded = readState(dir);
    expect(loaded).not.toBeNull();
    expect(loaded!.bazarr_legacy_translator_confirm_pending).toBe(true);
    expect(loaded!.bazarr_legacy_translator_removed_at).toBeUndefined();
  }

  // Delayed removal during a slow compose up with an intervening Bazarr restart:
  // clock advances from T+0s (start of up) to T+60s (after removal verification).
  // Intervening Bazarr restart at T+30s MUST NOT satisfy StartedAt >= removedAt (T+60s)!
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as any;

  try {
    let clockMs = Date.parse("2026-12-20T12:00:00.000Z");
    let upRan = false;
    const { deps } = makeDeps({
      now: () => clockMs,
      runStreaming: async (argv) => {
        if (argv.includes("up")) {
          // Simulate slow compose up finishing at T+60s.
          clockMs = Date.parse("2026-12-20T12:01:00.000Z");
          upRan = true;
        }
        return { ok: true, code: 0 };
      },
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv[1] === "ps" && argv.includes("label=com.docker.compose.service=ai-subtitle-translator") && !upRan) {
          return { ok: true, code: 0, stdout: `ctr-slow\tarrstack\tai-subtitle-translator\t${dir}\n`, stderr: "" };
        }
        if (argv.includes("ps") && argv.includes("bazarr")) {
          return { ok: true, code: 0, stdout: "bz-cid\n", stderr: "" };
        }
        if (argv[1] === "inspect") {
          // Bazarr restarted at T+30s (BEFORE removal verified at T+60s) -> must NOT clear!
          return { ok: true, code: 0, stdout: "2026-12-20T12:00:30.000Z\n", stderr: "" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });

    await silently(() => runUpdate(dir, deps));
    const after = readState(dir)!;
    expect(after.bazarr_legacy_translator_confirm_pending).toBe(true);
    expect(after.bazarr_legacy_translator_removed_at).toBe("2026-12-20T12:01:00.000Z");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("readStateOrExplain throws safe backup guidance leaving corrupt state.json untouched and migrates legacy numeric pending jobs", () => {
  const dir = makeInstallDir(true, false);
  const corruptContent = "{ not valid json";
  writeFileSync(join(dir, "state.json"), corruptContent);

  expect(() => readStateOrExplain(dir)).toThrow(/left untouched on disk.*state\.json\.bak.*--fresh deletes config\//);
  expect(readFileSync(join(dir, "state.json"), "utf-8")).toBe(corruptContent);

  // Legacy plain numeric AND null bazarr_providers_pending_jobs entries migrate cleanly to { job_id }.
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      ...VALID_STATE,
      install_dir: dir,
      bazarr_providers_pending_jobs: { opensubtitles: 77, podnapisi: null },
    }),
  );
  const migrated = readStateOrExplain(dir);
  expect(migrated?.bazarr_providers_pending_jobs).toEqual({
    opensubtitles: { job_id: 77 },
    podnapisi: { job_id: null },
  });

  // Whitespace-only persisted session must fail validation rather than entering keyed reconciliation.
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      ...VALID_STATE,
      install_dir: dir,
      bazarr_providers_pending_jobs: { opensubtitles: { job_id: 55, session: "   " } },
    }),
  );
  expect(() => readStateOrExplain(dir)).toThrow(/Cannot load/);
});

test("runUpdate seeds arr admin credentials from admin.txt after a failed install", async () => {
  // Regression for #6: an install that aborts at docker compose pull leaves the
  // arr containers running with no user in SQLite, so the admin.txt password is
  // rejected. update must seed it on the next run.
  const dir = makeInstallDir();
  writeFileSync(join(dir, "admin.txt"), "username: admin\npassword: s3cret-pw\ngenerated: now\n");
  const calls: any[] = [];
  const { deps } = makeDeps({
    seedArrAdmin: async (opts) => {
      calls.push(opts);
      return "seeded";
    },
  });

  await silently(() => runUpdate(dir, deps));

  expect(calls).toHaveLength(1);
  expect(calls[0].username).toBe("admin");
  expect(calls[0].password).toBe("s3cret-pw");
  expect(calls[0].baseUrl).toBe("http://localhost:8989");
  expect(calls[0].apiVersion).toBe("v3");
  const logTxt = readFileSync(join(dir, "update.log"), "utf-8");
  expect(logTxt).toContain("sonarr: seeded admin credentials");
});

test("runUpdate skips arr admin seeding when admin.txt is missing", async () => {
  const dir = makeInstallDir();
  let called = false;
  const { deps } = makeDeps({
    seedArrAdmin: async () => {
      called = true;
      return "seeded";
    },
  });

  await silently(() => runUpdate(dir, deps));

  expect(called).toBe(false);
  const logTxt = readFileSync(join(dir, "update.log"), "utf-8");
  expect(logTxt).toContain("admin.txt missing or unreadable");
});

test("runUpdate logs a warning and continues when arr admin seeding fails", async () => {
  const dir = makeInstallDir();
  writeFileSync(join(dir, "admin.txt"), "username: admin\npassword: pw\ngenerated: now\n");
  const { deps } = makeDeps({
    seedArrAdmin: async () => {
      throw new Error("HTTP 500");
    },
  });

  await silently(() => runUpdate(dir, deps));

  const logTxt = readFileSync(join(dir, "update.log"), "utf-8");
  expect(logTxt).toContain("warning: could not verify sonarr admin login");
  expect(logTxt).toContain("done.");
});

test("runUpdate summary reports changed service images", async () => {
  const dir = makeInstallDir();
  let captureCount = 0;
  const { deps } = makeDeps({
    captureImages: async () => {
      captureCount += 1;
      if (captureCount === 1) return new Map([["sonarr", "sha256:oldoldoldoldold"]]);
      return new Map([["sonarr", "sha256:newnewnewnewnew"]]);
    },
  });

  await silently(() => runUpdate(dir, deps));

  const contents = readFileSync(join(dir, "update.log"), "utf-8");
  expect(contents).toContain("sonarr:");
  expect(contents).toContain("oldoldoldold");
  expect(contents).toContain("newnewnewnew");
});

test("runUpdate logs a warning and retries Hub persistence when an in-progress state write fails", async () => {
  const dir = makeInstallDir(true, false);
  seedBazarrConfig(dir);
  writeState(dir, {
    ...VALID_STATE,
    install_dir: dir,
    services_enabled: ["sonarr", "bazarr", "flaresolverr"],
    api_keys: { bazarr: "BZKEY" },
    bazarr_providers_provisioned: [],
  });

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    if (u.endsWith("/provider-hub/catalog")) {
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    }
    if (u.endsWith("/provider-hub/providers")) {
      return new Response(
        JSON.stringify({ data: [{ provider_id: "opensubtitles", state: "active", enabled: true }] }),
        { status: 200 },
      );
    }
    if (u.endsWith("/api/system/announcements")) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as any;

  let hubWriteAttempts = 0;
  try {
    const { deps } = makeDeps({
      writeStateFn: (targetDir, nextState) => {
        hubWriteAttempts += 1;
        // Fail the first Hub persistence write (from onProgress) so activeState must NOT advance;
        // the final persistHubState call must then see the pending diff and succeed!
        if (hubWriteAttempts === 1) {
          throw new Error("simulated transient EIO");
        }
        writeState(targetDir, nextState);
      },
    });
    await silently(() => runUpdate(dir, deps));
  } finally {
    globalThis.fetch = origFetch;
  }

  expect(hubWriteAttempts).toBe(2);
  expect(readState(dir)?.bazarr_providers_provisioned).toEqual(["opensubtitles"]);
  const logTxt = readFileSync(join(dir, "update.log"), "utf-8");
  expect(logTxt).toContain("warning: could not persist Provider Hub state (simulated transient EIO)");
});

test("runUpdate aborts with ZERO Compose/Docker calls when Bazarr config path traverses a symlink or Unix socket", async () => {
  // Case 1: Symlinked config/bazarr directory
  const dir = makeInstallDir(true, false);
  const external = makeInstallDir(false, false);
  mkdirSync(join(external, "config"), { recursive: true });
  writeFileSync(join(external, "config", "config.yaml"), "auth:\n  apikey: external\n");
  mkdirSync(join(dir, "config"), { recursive: true });
  symlinkSync(external, join(dir, "config", "bazarr"));
  writeState(dir, {
    ...VALID_STATE,
    install_dir: dir,
    services_enabled: ["sonarr", "bazarr", "flaresolverr"],
    api_keys: { bazarr: "BZKEY" },
  });

  let captureCalls = 0;
  let execCalls = 0;
  const { deps, calls } = makeDeps({
    captureImages: async () => {
      captureCalls += 1;
      return new Map();
    },
    execFn: async () => {
      execCalls += 1;
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await expect(silently(() => runUpdate(dir, deps))).rejects.toThrow(/symlink/);
  // Must abort BEFORE captureImages, execFn, or any docker compose command!
  expect(captureCalls).toBe(0);
  expect(execCalls).toBe(0);
  expect(calls).toHaveLength(0);

  // Case 2: Unix-domain socket at config/bazarr/config/config.yaml
  const sockDir = makeInstallDir(true, false);
  const sockCfgDir = join(sockDir, "config", "bazarr", "config");
  mkdirSync(sockCfgDir, { recursive: true });
  const sockPath = join(sockCfgDir, "config.yaml");
  writeState(sockDir, {
    ...VALID_STATE,
    install_dir: sockDir,
    services_enabled: ["sonarr", "bazarr", "flaresolverr"],
    api_keys: { bazarr: "BZKEY" },
  });

  const server = createServer();
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(sockPath, () => res());
  });
  try {
    let sockCaptureCalls = 0;
    let sockExecCalls = 0;
    const { deps: sockDeps, calls: sockCalls } = makeDeps({
      captureImages: async () => {
        sockCaptureCalls += 1;
        return new Map();
      },
      execFn: async () => {
        sockExecCalls += 1;
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(silently(() => runUpdate(sockDir, sockDeps))).rejects.toThrow(/non-regular file/);
    expect(sockCaptureCalls).toBe(0);
    expect(sockExecCalls).toBe(0);
    expect(sockCalls).toHaveLength(0);
  } finally {
    await new Promise<void>((res) => server.close(() => res()));
  }
});

test("runUpdate rejects Compose-interpolated media paths ($) with ZERO Docker calls and aborts before up --remove-orphans on foreign Compose project collisions", async () => {
  // Case 1: Persisted storage_root containing '$' Compose interpolation -> abort before any Docker call.
  const badDir = makeInstallDir(true, false);
  writeState(badDir, {
    ...VALID_STATE,
    install_dir: badDir,
    storage_root: "/srv/${STACK}/config/media",
    services_enabled: ["sonarr"],
  });
  let badCapture = 0;
  let badExec = 0;
  const { deps: badDeps, calls: badCalls } = makeDeps({
    captureImages: async () => {
      badCapture += 1;
      return new Map();
    },
    execFn: async () => {
      badExec += 1;
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await expect(silently(() => runUpdate(badDir, badDeps))).rejects.toThrow(/variable interpolation/);
  expect(badCapture).toBe(0);
  expect(badExec).toBe(0);
  expect(badCalls).toHaveLength(0);

  // Case 1b: Persisted relative media path ('./data') or colon path ('/srv/disk:1') -> also abort with ZERO Docker calls!
  for (const invalidMedia of ["./data", "/srv/disk:1/media"]) {
    writeState(badDir, {
      ...VALID_STATE,
      install_dir: badDir,
      storage_root: invalidMedia,
      services_enabled: ["sonarr"],
    });
    await expect(silently(() => runUpdate(badDir, badDeps))).rejects.toThrow(/Invalid storage configuration/);
  }
  expect(badCapture).toBe(0);
  expect(badExec).toBe(0);
  expect(badCalls).toHaveLength(0);

  // Case 1c: Invalid install directory containing '$' or ':' -> abort with ZERO capture/Docker calls!
  const parentRoot = makeInstallDir(false, false);
  for (const badDirName of ["stack$bad", "stack:1"]) {
    const invalidInstallDir = join(parentRoot, badDirName);
    mkdirSync(invalidInstallDir, { recursive: true });
    writeFileSync(join(invalidInstallDir, "docker-compose.yml"), "services:\n  sonarr:\n    image: x\n");
    writeState(invalidInstallDir, {
      ...VALID_STATE,
      install_dir: invalidInstallDir,
      storage_root: "/mnt/media",
      services_enabled: ["sonarr"],
    });
    await expect(silently(() => runUpdate(invalidInstallDir, badDeps))).rejects.toThrow(
      /Invalid install directory/,
    );
  }
  expect(badCapture).toBe(0);
  expect(badExec).toBe(0);
  expect(badCalls).toHaveLength(0);

  // Case 2: Foreign container sharing Compose project name -> abort BEFORE `docker compose up -d --remove-orphans`!
  const collisionDir = makeInstallDir(true, false);
  writeState(collisionDir, {
    ...VALID_STATE,
    install_dir: collisionDir,
    services_enabled: ["sonarr"],
  });
  const { deps: colDeps, calls: colCalls } = makeDeps({
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv[1] === "ps" && argv.includes("label=com.docker.compose.project=arrstack")) {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ id: "foreign1234567890", dir: "/srv/other-arrstack" }) + "\n",
          stderr: "",
        };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await expect(silently(() => runUpdate(collisionDir, colDeps))).rejects.toThrow(
    /different or unknown working directory/,
  );
  expect(colCalls.some((c) => c.argv.includes("up"))).toBe(false);

  // Case 3: Symlinked update.log, admin.txt, .env, or Caddyfile is rejected with UnsafePathError
  // BEFORE captureImages, execFn, runStreaming, or any external file mutation.
  const externalFile = join(makeInstallDir(false, false), "outside.txt");
  writeFileSync(externalFile, "DO-NOT-TOUCH");
  for (const symlinkName of ["update.log", "admin.txt", ".env", "Caddyfile"]) {
    const symDir = makeInstallDir(true, false);
    writeState(symDir, {
      ...VALID_STATE,
      install_dir: symDir,
      services_enabled: ["caddy", "sonarr"],
    });
    symlinkSync(externalFile, join(symDir, symlinkName));
    let captureCount = 0;
    let execCount = 0;
    const { deps: symDeps, calls: symStreamCalls } = makeDeps({
      captureImages: async () => {
        captureCount += 1;
        return {};
      },
      execFn: async () => {
        execCount += 1;
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(silently(() => runUpdate(symDir, symDeps))).rejects.toThrow(UnsafePathError);
    expect(captureCount).toBe(0);
    expect(execCount).toBe(0);
    expect(symStreamCalls).toHaveLength(0);
    expect(readFileSync(externalFile, "utf-8")).toBe("DO-NOT-TOUCH");
  }

  // Case 4: Updating an existing real Caddyfile writes compose as mode 0600, persists
  // caddy_recreate_pending if caddy recreate fails, and retries recreation on the next update.
  const caddyUpdateDir = makeInstallDir(true, false);
  writeState(caddyUpdateDir, {
    ...VALID_STATE,
    install_dir: caddyUpdateDir,
    services_enabled: ["caddy", "sonarr"],
  });
  writeFileSync(join(caddyUpdateDir, "Caddyfile"), "# old caddyfile\n");
  let caddyForceRecreates = 0;
  let failRecreate = true;
  const { deps: caddyDeps } = makeDeps({
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv.includes("--force-recreate") && argv.includes("caddy")) {
        caddyForceRecreates += 1;
        if (failRecreate) {
          return { ok: false, code: 1, stdout: "", stderr: "recreate failed" };
        }
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await expect(silently(() => runUpdate(caddyUpdateDir, caddyDeps))).rejects.toThrow(
    /failed to recreate caddy/,
  );
  expect(caddyForceRecreates).toBe(1);
  expect(statSync(join(caddyUpdateDir, "docker-compose.yml")).mode & 0o777).toBe(0o600);
  expect(readState(caddyUpdateDir)?.caddy_recreate_pending).toBe(true);

  failRecreate = false;
  await silently(() => runUpdate(caddyUpdateDir, caddyDeps));
  expect(caddyForceRecreates).toBe(2);
  expect(readState(caddyUpdateDir)?.caddy_recreate_pending).toBeUndefined();
});

test("runUpdate persists caddy_recreate_pending before replacing Caddyfile and preserves legacy translator removal across rollback and caddy recreate failure", async () => {
  // Case A: caddy_recreate_pending is persisted BEFORE build/pull/up so an
  // interrupted update still force-recreates caddy on the next run.
  const crashDir = makeInstallDir(true, false);
  writeState(crashDir, {
    ...VALID_STATE,
    install_dir: crashDir,
    services_enabled: ["caddy", "sonarr"],
  });
  writeFileSync(join(crashDir, "Caddyfile"), "# stale caddyfile\n");
  let pendingBeforeBuild: boolean | undefined;
  const { deps: crashDeps } = makeDeps({
    runStreaming: async (argv) => {
      if (argv.includes("build")) {
        pendingBeforeBuild = readState(crashDir)?.caddy_recreate_pending;
      }
      return { ok: true, code: 0 };
    },
  });
  await silently(() => runUpdate(crashDir, crashDeps));
  expect(pendingBeforeBuild).toBe(true);
  expect(readState(crashDir)?.caddy_recreate_pending).toBeUndefined();

  // Case B: Partial `up` failure after removing an owned legacy translator container
  // with a changed Caddyfile preserves BOTH bazarr_legacy_translator_confirm_pending
  // (with removed_at) AND caddy_recreate_pending across Caddyfile rollback.
  const rollbackDir = makeInstallDir(true, false);
  seedBazarrConfig(rollbackDir);
  writeState(rollbackDir, {
    ...VALID_STATE,
    install_dir: rollbackDir,
    services_enabled: ["caddy", "bazarr", "ai-subtitle-translator"],
    api_keys: { bazarr: "BZKEY" },
  });
  writeFileSync(join(rollbackDir, "Caddyfile"), "# pre-update caddyfile\n");
  let upAttempted = false;
  const { deps: rollbackDeps } = makeDeps({
    runStreaming: async (argv) => {
      if (argv.includes("up")) {
        upAttempted = true;
        return { ok: false, code: 1 };
      }
      return { ok: true, code: 0 };
    },
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv.includes("ps") && argv.some((a) => a.includes("ai-subtitle-translator"))) {
        if (!upAttempted) {
          return {
            ok: true,
            code: 0,
            stdout: `legacy123456\tarrstack\tai-subtitle-translator\t${rollbackDir}\n`,
            stderr: "",
          };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      if (argv.includes("inspect") && argv.includes("legacy123456")) {
        return { ok: false, code: 1, stdout: "", stderr: "No such object: legacy123456" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await expect(silently(() => runUpdate(rollbackDir, rollbackDeps))).rejects.toThrow(
    /docker compose up failed/,
  );
  expect(readFileSync(join(rollbackDir, "Caddyfile"), "utf-8")).toBe("# pre-update caddyfile\n");
  const afterRollback = readState(rollbackDir);
  expect(afterRollback?.caddy_recreate_pending).toBe(true);
  expect(afterRollback?.bazarr_legacy_translator_confirm_pending).toBe(true);
  expect(typeof afterRollback?.bazarr_legacy_translator_removed_at).toBe("string");

  // Case C: `up` succeeds removing an owned legacy translator container, then
  // `caddy` --force-recreate fails; BOTH legacy translator confirmation state
  // AND caddy_recreate_pending are persisted together.
  const recreateFailDir = makeInstallDir(true, false);
  seedBazarrConfig(recreateFailDir);
  writeState(recreateFailDir, {
    ...VALID_STATE,
    install_dir: recreateFailDir,
    services_enabled: ["caddy", "bazarr", "ai-subtitle-translator"],
    api_keys: { bazarr: "BZKEY" },
  });
  writeFileSync(join(recreateFailDir, "Caddyfile"), "# pre-update caddyfile\n");
  let upDone = false;
  const { deps: recreateFailDeps } = makeDeps({
    runStreaming: async (argv) => {
      if (argv.includes("up")) upDone = true;
      return { ok: true, code: 0 };
    },
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv.includes("ps") && argv.some((a) => a.includes("ai-subtitle-translator"))) {
        if (!upDone) {
          return {
            ok: true,
            code: 0,
            stdout: `legacy999999\tarrstack\tai-subtitle-translator\t${recreateFailDir}\n`,
            stderr: "",
          };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      if (argv.includes("inspect") && argv.includes("legacy999999")) {
        return { ok: false, code: 1, stdout: "", stderr: "No such object: legacy999999" };
      }
      if (argv.includes("--force-recreate") && argv.includes("caddy")) {
        return { ok: false, code: 1, stdout: "", stderr: "caddy recreate error" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await expect(silently(() => runUpdate(recreateFailDir, recreateFailDeps))).rejects.toThrow(
    /failed to recreate caddy/,
  );
  const afterRecreateFail = readState(recreateFailDir);
  expect(afterRecreateFail?.caddy_recreate_pending).toBe(true);
  expect(afterRecreateFail?.bazarr_legacy_translator_confirm_pending).toBe(true);
  expect(typeof afterRecreateFail?.bazarr_legacy_translator_removed_at).toBe("string");
  expect(afterRecreateFail?.services_enabled).not.toContain("ai-subtitle-translator");

  // Case D: `execFn` THROWS (rejects) during `--force-recreate caddy`; verified
  // legacy translator removal AND caddy_recreate_pending were ALREADY persisted
  // before `execFn` was invoked.
  const throwDir = makeInstallDir(true, false);
  seedBazarrConfig(throwDir);
  writeState(throwDir, {
    ...VALID_STATE,
    install_dir: throwDir,
    services_enabled: ["caddy", "bazarr", "ai-subtitle-translator"],
    api_keys: { bazarr: "BZKEY" },
  });
  writeFileSync(join(throwDir, "Caddyfile"), "# pre-update caddyfile\n");
  let upDoneD = false;
  let stateBeforeRecreateThrow: ReturnType<typeof readState> = null;
  const { deps: throwDeps } = makeDeps({
    runStreaming: async (argv) => {
      if (argv.includes("up")) upDoneD = true;
      return { ok: true, code: 0 };
    },
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv.includes("ps") && argv.some((a) => a.includes("ai-subtitle-translator"))) {
        if (!upDoneD) {
          return {
            ok: true,
            code: 0,
            stdout: `legacy777777\tarrstack\tai-subtitle-translator\t${throwDir}\n`,
            stderr: "",
          };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      if (argv.includes("inspect") && argv.includes("legacy777777")) {
        return { ok: false, code: 1, stdout: "", stderr: "No such object: legacy777777" };
      }
      if (argv.includes("--force-recreate") && argv.includes("caddy")) {
        stateBeforeRecreateThrow = readState(throwDir);
        throw new Error("simulated execFn transport crash");
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await expect(silently(() => runUpdate(throwDir, throwDeps))).rejects.toThrow(
    /simulated execFn transport crash/,
  );
  expect(stateBeforeRecreateThrow?.bazarr_legacy_translator_confirm_pending).toBe(true);
  expect(typeof stateBeforeRecreateThrow?.bazarr_legacy_translator_removed_at).toBe("string");
  expect(stateBeforeRecreateThrow?.caddy_recreate_pending).toBe(true);
  const afterThrow = readState(throwDir);
  expect(afterThrow?.bazarr_legacy_translator_confirm_pending).toBe(true);
  expect(afterThrow?.caddy_recreate_pending).toBe(true);

  // Case E1: Missing Caddyfile on disk with an existing Caddy container persists
  // caddy_recreate_pending before build and force-recreates caddy so any
  // running container bound to a deleted inode mounts the recreated file.
  const missingCaddyDir = makeInstallDir(true, false);
  writeState(missingCaddyDir, {
    ...VALID_STATE,
    install_dir: missingCaddyDir,
    services_enabled: ["caddy", "sonarr"],
  });
  let missingPendingBeforeBuild: boolean | undefined;
  let missingRecreates = 0;
  const { deps: missingCaddyDeps } = makeDeps({
    runStreaming: async (argv) => {
      if (argv.includes("build")) {
        missingPendingBeforeBuild = readState(missingCaddyDir)?.caddy_recreate_pending;
      }
      return { ok: true, code: 0 };
    },
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv.includes("ps") && argv.includes("-aq") && argv.includes("caddy")) {
        return { ok: true, code: 0, stdout: "caddy-container-123\n", stderr: "" };
      }
      if (argv.includes("--force-recreate") && argv.includes("caddy")) {
        missingRecreates += 1;
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await silently(() => runUpdate(missingCaddyDir, missingCaddyDeps));
  expect(missingPendingBeforeBuild).toBe(true);
  expect(missingRecreates).toBe(1);
  expect(readState(missingCaddyDir)?.caddy_recreate_pending).toBeUndefined();

  // Case E2: Missing Caddyfile on disk when NO Caddy container exists skips
  // redundant force-recreate after `up -d` creates Caddy with the new file.
  const noCaddyContainerDir = makeInstallDir(true, false);
  writeState(noCaddyContainerDir, {
    ...VALID_STATE,
    install_dir: noCaddyContainerDir,
    services_enabled: ["caddy", "sonarr"],
  });
  let noContainerRecreates = 0;
  const { deps: noContainerDeps } = makeDeps({
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv.includes("ps") && argv.includes("-aq") && argv.includes("caddy")) {
        return { ok: true, code: 0, stdout: "", stderr: "" };
      }
      if (argv.includes("--force-recreate") && argv.includes("caddy")) {
        noContainerRecreates += 1;
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await silently(() => runUpdate(noCaddyContainerDir, noContainerDeps));
  expect(noContainerRecreates).toBe(0);
  expect(readState(noCaddyContainerDir)?.caddy_recreate_pending).toBeUndefined();

  // Case E3: Missing Caddyfile on disk when `ps -aq caddy` FAILS fails safe
  // (persists caddy_recreate_pending before build and force-recreates caddy).
  const failedPsCaddyDir = makeInstallDir(true, false);
  writeState(failedPsCaddyDir, {
    ...VALID_STATE,
    install_dir: failedPsCaddyDir,
    services_enabled: ["caddy", "sonarr"],
  });
  let failedPsPendingBeforeBuild: boolean | undefined;
  let failedPsRecreates = 0;
  const { deps: failedPsDeps } = makeDeps({
    runStreaming: async (argv) => {
      if (argv.includes("build")) {
        failedPsPendingBeforeBuild = readState(failedPsCaddyDir)?.caddy_recreate_pending;
      }
      return { ok: true, code: 0 };
    },
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv.includes("ps") && argv.includes("-aq") && argv.includes("caddy")) {
        return { ok: false, code: 1, stdout: "", stderr: "docker daemon timeout" };
      }
      if (argv.includes("--force-recreate") && argv.includes("caddy")) {
        failedPsRecreates += 1;
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await silently(() => runUpdate(failedPsCaddyDir, failedPsDeps));
  expect(failedPsPendingBeforeBuild).toBe(true);
  expect(failedPsRecreates).toBe(1);
  expect(readState(failedPsCaddyDir)?.caddy_recreate_pending).toBeUndefined();
  expect(readFileSync(join(failedPsCaddyDir, "update.log"), "utf-8")).toContain(
    "could not inspect existing caddy container",
  );

  // Case F: Stale caddy_recreate_pending is cleared without invoking
  // --force-recreate when caddy is disabled.
  const disabledCaddyDir = makeInstallDir(true, false);
  writeState(disabledCaddyDir, {
    ...VALID_STATE,
    install_dir: disabledCaddyDir,
    services_enabled: ["sonarr"],
    caddy_recreate_pending: true,
  });
  let disabledRecreates = 0;
  const { deps: disabledCaddyDeps } = makeDeps({
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv.includes("--force-recreate") && argv.includes("caddy")) {
        disabledRecreates += 1;
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await silently(() => runUpdate(disabledCaddyDir, disabledCaddyDeps));
  expect(disabledRecreates).toBe(0);
  expect(readState(disabledCaddyDir)?.caddy_recreate_pending).toBeUndefined();
});

test("runUpdate rejects missing, incomplete, invalid, or unreadable Bazarr config.yaml with ZERO Docker calls while preserving deliberate auth.type: null", async () => {
  // Missing config.yaml, empty/comment/null files, incomplete YAML mappings, and
  // invalid auth.type on a completed install must all abort BEFORE captureImages
  // or any Docker/Compose command.
  const badVariants = [
    "missing",
    "",
    "# comment-only\n   \n",
    "null\n",
    "{}\n",
    "general:\n  setup_complete: true\n",
    "auth:\n  apikey: existing-key\n",
    "auth:\n  type: bogus\n",
    "auth:\n  type: ''\n",
  ] as const;
  for (const variant of badVariants) {
    const dir = makeInstallDir(true, false);
    writeState(dir, {
      ...VALID_STATE,
      install_dir: dir,
      services_enabled: ["sonarr", "bazarr", "flaresolverr"],
      api_keys: { bazarr: "BZKEY" },
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    if (variant !== "missing") {
      seedBazarrConfig(dir, variant);
    }
    let captureCount = 0;
    let execCount = 0;
    const { deps, calls } = makeDeps({
      captureImages: async () => {
        captureCount += 1;
        return new Map();
      },
      execFn: async () => {
        execCount += 1;
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(silently(() => runUpdate(dir, deps))).rejects.toThrow(
      /(missing|incomplete or invalid).*secrets_encryption_key.*arrstack install --resume/i,
    );
    expect(captureCount).toBe(0);
    expect(execCount).toBe(0);
    expect(calls).toHaveLength(0);
  }

  // Unreadable config.yaml (mode 000 when non-root) must also abort with zero Docker calls.
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    const unreadableDir = makeInstallDir(true, false);
    seedBazarrConfig(unreadableDir, "auth:\n  type: form\n  apikey: BZKEY\n");
    writeState(unreadableDir, {
      ...VALID_STATE,
      install_dir: unreadableDir,
      services_enabled: ["sonarr", "bazarr", "flaresolverr"],
      api_keys: { bazarr: "BZKEY" },
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    const cfgPath = join(unreadableDir, "config", "bazarr", "config", "config.yaml");
    chmodSync(cfgPath, 0o000);
    let captureCount = 0;
    let execCount = 0;
    const { deps, calls } = makeDeps({
      captureImages: async () => {
        captureCount += 1;
        return new Map();
      },
      execFn: async () => {
        execCount += 1;
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    try {
      await expect(silently(() => runUpdate(unreadableDir, deps))).rejects.toThrow(
        /Cannot read Bazarr configuration.*sudo chown 1000:1000.*secrets_encryption_key/i,
      );
      expect(captureCount).toBe(0);
      expect(execCount).toBe(0);
      expect(calls).toHaveLength(0);
    } finally {
      chmodSync(cfgPath, 0o600);
    }
  }

  // Deliberate auth.type: null (and basic) in a non-empty config.yaml are preserved and update normally.
  const authNullDir = makeInstallDir(true, false);
  seedBazarrConfig(authNullDir, "auth:\n  type: null\n  apikey: keep-null-auth-key\n");
  writeState(authNullDir, {
    ...VALID_STATE,
    install_dir: authNullDir,
    services_enabled: ["sonarr", "bazarr", "flaresolverr"],
    api_keys: { bazarr: "keep-null-auth-key" },
    install_completed_at: "2026-12-19T00:00:00.000Z",
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    const { deps, calls } = makeDeps();
    await silently(() => runUpdate(authNullDir, deps));
    expect(calls.some((c) => c.argv.includes("up"))).toBe(true);
    expect(readFileSync(join(authNullDir, "config", "bazarr", "config", "config.yaml"), "utf-8")).toContain(
      "type: null",
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("runUpdate handles bazarr_restart_pending across disabled bazarr, up recreation, and failed up or caddy recreate", async () => {
  // 1. Disabled bazarr clears bazarr_restart_pending without invoking restart.
  const disabledDir = makeInstallDir(true, false);
  writeState(disabledDir, {
    ...VALID_STATE,
    install_dir: disabledDir,
    services_enabled: ["sonarr"],
    bazarr_restart_pending: true,
    install_completed_at: "2026-12-19T00:00:00.000Z",
  });
  let disabledRestarts = 0;
  const { deps: disabledDeps } = makeDeps({
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv.includes("restart") && argv.includes("bazarr")) {
        disabledRestarts += 1;
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await silently(() => runUpdate(disabledDir, disabledDeps));
  expect(disabledRestarts).toBe(0);
  expect(readState(disabledDir)?.bazarr_restart_pending).toBeUndefined();

  // 2. When `up -d` recreated Bazarr+ after upStartedAtMs AND credentials match admin.txt,
  // skip redundant restart and clear marker.
  const recreatedDir = makeInstallDir(true, false);
  const matchingHash = bazarrPbkdf2Hash("AdminPass123!");
  writeAdminCredentials(recreatedDir, "admin", "AdminPass123!");
  seedBazarrConfig(
    recreatedDir,
    `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n`,
  );
  writeState(recreatedDir, {
    ...VALID_STATE,
    install_dir: recreatedDir,
    services_enabled: ["bazarr", "flaresolverr"],
    api_keys: { bazarr: "BZKEY" },
    bazarr_restart_pending: true,
    install_completed_at: "2026-12-19T00:00:00.000Z",
  });
  let recreatedRestarts = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    const fixedUpMs = Date.parse("2026-12-20T12:00:00.000Z");
    const { deps: recreatedDeps } = makeDeps({
      now: () => fixedUpMs,
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
          return { ok: true, code: 0, stdout: "bz-fresh-cid\n", stderr: "" };
        }
        if (argv.includes("inspect") && argv.includes("bz-fresh-cid")) {
          return { ok: true, code: 0, stdout: "2026-12-20T12:00:05.000Z\n", stderr: "" };
        }
        if (argv.includes("restart") && argv.includes("bazarr")) {
          recreatedRestarts += 1;
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await silently(() => runUpdate(recreatedDir, recreatedDeps));
    expect(recreatedRestarts).toBe(0);
    expect(readState(recreatedDir)?.bazarr_restart_pending).toBeUndefined();

    // 3. bazarr_restart_pending survives when `up` fails OR when Caddy recreate fails.
    const upFailDir = makeInstallDir(true, false);
    writeAdminCredentials(upFailDir, "admin", "AdminPass123!");
    seedBazarrConfig(
      upFailDir,
      `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n`,
    );
    writeState(upFailDir, {
      ...VALID_STATE,
      install_dir: upFailDir,
      services_enabled: ["caddy", "bazarr", "flaresolverr"],
      api_keys: { bazarr: "BZKEY" },
      bazarr_restart_pending: true,
      bazarr_restart_expected_auth_type: "form",
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    writeFileSync(join(upFailDir, "Caddyfile"), "# old caddy\n");
    const { deps: upFailDeps } = makeDeps({
      runStreaming: async (argv) => (argv.includes("up") ? { ok: false, code: 1 } : { ok: true, code: 0 }),
    });
    await expect(silently(() => runUpdate(upFailDir, upFailDeps))).rejects.toThrow(
      /docker compose up failed/,
    );
    expect(readState(upFailDir)?.bazarr_restart_pending).toBe(true);

    const caddyFailDir = makeInstallDir(true, false);
    writeAdminCredentials(caddyFailDir, "admin", "AdminPass123!");
    seedBazarrConfig(
      caddyFailDir,
      `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n`,
    );
    writeState(caddyFailDir, {
      ...VALID_STATE,
      install_dir: caddyFailDir,
      services_enabled: ["caddy", "bazarr", "flaresolverr"],
      api_keys: { bazarr: "BZKEY" },
      bazarr_restart_pending: true,
      bazarr_restart_expected_auth_type: "form",
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    writeFileSync(join(caddyFailDir, "Caddyfile"), "# old caddy\n");
    const { deps: caddyFailDeps } = makeDeps({
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv.includes("--force-recreate") && argv.includes("caddy")) {
          return { ok: false, code: 1, stdout: "", stderr: "caddy recreate failed" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(silently(() => runUpdate(caddyFailDir, caddyFailDeps))).rejects.toThrow(
      /failed to recreate caddy/,
    );
    expect(readState(caddyFailDir)?.bazarr_restart_pending).toBe(true);
    expect(readState(caddyFailDir)?.caddy_recreate_pending).toBe(true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("runUpdate refuses to clear bazarr_restart_pending when config.yaml credentials mismatch admin.txt or are clobbered during restart", async () => {
  const matchingHash = bazarrPbkdf2Hash("AdminPass123!");
  const staleHash = bazarrPbkdf2Hash("OldStalePass!");

  // 1. Stale password in config.yaml -> abort BEFORE any Docker calls with install --resume
  // and keep bazarr_restart_pending: true.
  const staleDir = makeInstallDir(true, false);
  writeAdminCredentials(staleDir, "admin", "AdminPass123!");
  seedBazarrConfig(
    staleDir,
    `auth:\n  type: form\n  username: "admin"\n  password: "${staleHash}"\n  apikey: BZKEY\n`,
  );
  writeState(staleDir, {
    ...VALID_STATE,
    install_dir: staleDir,
    services_enabled: ["bazarr", "flaresolverr"],
    api_keys: { bazarr: "BZKEY" },
    bazarr_restart_pending: true,
    bazarr_restart_expected_auth_type: "form",
    install_completed_at: "2026-12-19T00:00:00.000Z",
  });
  let staleDockerCalls = 0;
  const fixedUpMs = Date.parse("2026-12-20T12:00:00.000Z");
  const { deps: staleDeps } = makeDeps({
    now: () => fixedUpMs,
    captureImages: async () => {
      staleDockerCalls += 1;
      return new Map();
    },
    runStreaming: async () => {
      staleDockerCalls += 1;
      return { ok: true, code: 0 };
    },
    execFn: async () => {
      staleDockerCalls += 1;
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await expect(silently(() => runUpdate(staleDir, staleDeps))).rejects.toThrow(/install --resume/i);
  expect(staleDockerCalls).toBe(0);
  expect(readState(staleDir)?.bazarr_restart_pending).toBe(true);

  // 2. Matching password but mismatched username in config.yaml -> abort BEFORE Docker calls.
  const wrongUserDir = makeInstallDir(true, false);
  writeAdminCredentials(wrongUserDir, "alice", "AdminPass123!");
  seedBazarrConfig(
    wrongUserDir,
    `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n`,
  );
  writeState(wrongUserDir, {
    ...VALID_STATE,
    install_dir: wrongUserDir,
    admin: { username: "alice" },
    services_enabled: ["bazarr", "flaresolverr"],
    api_keys: { bazarr: "BZKEY" },
    bazarr_restart_pending: true,
    bazarr_restart_expected_auth_type: "form",
    install_completed_at: "2026-12-19T00:00:00.000Z",
  });
  let wrongUserDockerCalls = 0;
  const { deps: wrongUserDeps } = makeDeps({
    captureImages: async () => {
      wrongUserDockerCalls += 1;
      return new Map();
    },
    runStreaming: async () => {
      wrongUserDockerCalls += 1;
      return { ok: true, code: 0 };
    },
    execFn: async () => {
      wrongUserDockerCalls += 1;
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await expect(silently(() => runUpdate(wrongUserDir, wrongUserDeps))).rejects.toThrow(
    /install --resume/i,
  );
  expect(wrongUserDockerCalls).toBe(0);
  expect(readState(wrongUserDir)?.bazarr_restart_pending).toBe(true);

  // 3. Unexpected auth.type: null fails closed BEFORE Docker calls both when expected mode is
  // "form" AND when legacy state omitted bazarr_restart_expected_auth_type; deliberate
  // bazarr_restart_expected_auth_type: null succeeds and clears both fields.
  for (const expectedAuth of ["form" as const, undefined]) {
    const nullAuthDir = makeInstallDir(true, false);
    writeAdminCredentials(nullAuthDir, "admin", "AdminPass123!");
    seedBazarrConfig(nullAuthDir, "auth:\n  type: null\n  apikey: BZKEY\n");
    writeState(nullAuthDir, {
      ...VALID_STATE,
      install_dir: nullAuthDir,
      services_enabled: ["bazarr", "flaresolverr"],
      api_keys: { bazarr: "BZKEY" },
      bazarr_restart_pending: true,
      ...(expectedAuth !== undefined ? { bazarr_restart_expected_auth_type: expectedAuth } : {}),
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    let nullDockerCalls = 0;
    const { deps: nullDeps } = makeDeps({
      captureImages: async () => {
        nullDockerCalls += 1;
        return new Map();
      },
      runStreaming: async () => {
        nullDockerCalls += 1;
        return { ok: true, code: 0 };
      },
      execFn: async () => {
        nullDockerCalls += 1;
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(silently(() => runUpdate(nullAuthDir, nullDeps))).rejects.toThrow(
      /install --resume/i,
    );
    expect(nullDockerCalls).toBe(0);
    expect(readState(nullAuthDir)?.bazarr_restart_pending).toBe(true);
  }

  const deliberateNullDir = makeInstallDir(true, false);
  writeAdminCredentials(deliberateNullDir, "admin", "AdminPass123!");
  seedBazarrConfig(deliberateNullDir, "auth:\n  type: null\n  apikey: BZKEY\n");
  writeState(deliberateNullDir, {
    ...VALID_STATE,
    install_dir: deliberateNullDir,
    services_enabled: ["bazarr", "flaresolverr"],
    api_keys: { bazarr: "BZKEY" },
    bazarr_restart_pending: true,
    bazarr_restart_expected_auth_type: null,
    install_completed_at: "2026-12-19T00:00:00.000Z",
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    if (u.endsWith("/provider-hub/catalog")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    if (u.endsWith("/provider-hub/providers")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    if (u.endsWith("/api/system/announcements")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    const { deps: delibNullDeps } = makeDeps();
    await silently(() => runUpdate(deliberateNullDir, delibNullDeps));
    expect(readState(deliberateNullDir)?.bazarr_restart_pending).toBeUndefined();
    expect(readState(deliberateNullDir)?.bazarr_restart_expected_auth_type).toBeUndefined();
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3b. Hand-edited admin.txt with trailing space on username reconciles cleanly in BOTH
  // runUpdate's pending credential check and the Provider Hub password-confirmation request.
  const handEditedDir = makeInstallDir(true, false);
  writeFileSync(
    join(handEditedDir, "admin.txt"),
    "username: admin \npassword: AdminPass123!\ngenerated: now\n",
    { mode: 0o600 },
  );
  seedBazarrConfig(
    handEditedDir,
    `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n`,
  );
  writeState(handEditedDir, {
    ...VALID_STATE,
    install_dir: handEditedDir,
    admin: { username: "admin" },
    services_enabled: ["bazarr", "flaresolverr"],
    api_keys: { bazarr: "BZKEY" },
    bazarr_restart_pending: true,
    bazarr_restart_expected_auth_type: "form",
    bazarr_providers_provisioned: [],
    install_completed_at: "2026-12-19T00:00:00.000Z",
  });
  let hubAccountBody = "";
  let installAttempts = 0;
  let installedOpenSub = false;
  globalThis.fetch = (async (url: any, init?: any) => {
    const u = String(url);
    if (u.endsWith("/provider-hub/catalog")) {
      return new Response(
        JSON.stringify({
          entries: [
            {
              provider_id: "opensubtitles",
              name: "OpenSubtitles",
              source: "official",
              version: "1.0.0",
              trusted: true,
              manifest: { provider_id: "opensubtitles", name: "OpenSubtitles" },
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (u.endsWith("/provider-hub/providers")) {
      return new Response(
        JSON.stringify({
          data: installedOpenSub
            ? [{ id: "opensubtitles", name: "opensubtitles", enabled: true }]
            : [],
        }),
        { status: 200 },
      );
    }
    if (u.endsWith("/provider-hub/installations") && init?.method === "POST") {
      installAttempts += 1;
      if (installAttempts === 1) {
        return new Response(
          JSON.stringify({ code: "confirm_password", auth_type: "basic" }),
          { status: 403 },
        );
      }
      installedOpenSub = true;
      return new Response(JSON.stringify({ status: "installed" }), { status: 200 });
    }
    if (u.endsWith("/api/system/account/confirm") && init?.method === "POST") {
      hubAccountBody = String(init.body ?? "");
      return new Response("{}", { status: 200 });
    }
    if (u.endsWith("/api/system/announcements")) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    const { deps: handEditedDeps } = makeDeps();
    await silently(() => runUpdate(handEditedDir, handEditedDeps));
    expect(readState(handEditedDir)?.bazarr_restart_pending).toBeUndefined();
    expect(hubAccountBody).toContain("username=admin");
    expect(hubAccountBody).not.toContain("username=admin+");
    expect(hubAccountBody).not.toContain("username=admin%20");
  } finally {
    globalThis.fetch = origFetch;
  }

  // 4. Credentials match before restart, then Bazarr+ clobbers config.yaml during restart ->
  // abort with overwritten-during-restart error and keep bazarr_restart_pending: true.
  const clobberDir = makeInstallDir(true, false);
  writeAdminCredentials(clobberDir, "admin", "AdminPass123!");
  seedBazarrConfig(
    clobberDir,
    `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n`,
  );
  writeState(clobberDir, {
    ...VALID_STATE,
    install_dir: clobberDir,
    services_enabled: ["bazarr", "flaresolverr"],
    api_keys: { bazarr: "BZKEY" },
    bazarr_restart_pending: true,
    install_completed_at: "2026-12-19T00:00:00.000Z",
  });
  const { deps: clobberDeps } = makeDeps({
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv.includes("restart") && argv.includes("bazarr")) {
        seedBazarrConfig(
          clobberDir,
          `auth:\n  type: form\n  username: "admin"\n  password: "${staleHash}"\n  apikey: BZKEY\n`,
        );
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await expect(silently(() => runUpdate(clobberDir, clobberDeps))).rejects.toThrow(
    /overwritten during restart/i,
  );
  expect(readState(clobberDir)?.bazarr_restart_pending).toBe(true);

  // 4b. Rolled-back auth.session_generation with a previous PBKDF2 hash of the SAME plaintext
  // password must NOT clear bazarr_restart_pending (neither pre-deploy nor post-restart).
  const rollbackDir = makeInstallDir(true, false);
  writeAdminCredentials(rollbackDir, "admin", "AdminPass123!");
  const otherHashSamePass = bazarrPbkdf2Hash("AdminPass123!");
  seedBazarrConfig(
    rollbackDir,
    `auth:\n  type: form\n  username: "admin"\n  password: "${otherHashSamePass}"\n  apikey: BZKEY\n  session_generation: 20\n`,
  );
  writeState(rollbackDir, {
    ...VALID_STATE,
    install_dir: rollbackDir,
    services_enabled: ["bazarr", "flaresolverr"],
    api_keys: { bazarr: "BZKEY" },
    bazarr_restart_pending: true,
    bazarr_restart_expected_auth_type: "form",
    bazarr_restart_expected_session_generation: 21,
    bazarr_session_generation: 21,
    install_completed_at: "2026-12-19T00:00:00.000Z",
  });
  let rollbackDockerCalls = 0;
  const { deps: rollbackDeps } = makeDeps({
    execFn: async () => {
      rollbackDockerCalls += 1;
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await expect(silently(() => runUpdate(rollbackDir, rollbackDeps))).rejects.toThrow(
    /session_generation.*install --resume/i,
  );
  expect(rollbackDockerCalls).toBe(0);
  expect(readState(rollbackDir)?.bazarr_restart_pending).toBe(true);

  // If generation matches (21) before restart, then Bazarr+ flushes back to generation 20
  // (still with a matching PBKDF2 hash of the same password) during restart, update aborts
  // and keeps bazarr_restart_pending set.
  seedBazarrConfig(
    rollbackDir,
    `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 21\n`,
  );
  const { deps: rollbackClobberDeps } = makeDeps({
    execFn: async (cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      if (argv.includes("config") && argv.includes("--format")) {
        return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
      }
      if (argv.includes("restart") && argv.includes("bazarr")) {
        seedBazarrConfig(
          rollbackDir,
          `auth:\n  type: form\n  username: "admin"\n  password: "${otherHashSamePass}"\n  apikey: BZKEY\n  session_generation: 20\n`,
        );
      }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  await expect(silently(() => runUpdate(rollbackDir, rollbackClobberDeps))).rejects.toThrow(
    /overwritten during restart/i,
  );
  expect(readState(rollbackDir)?.bazarr_restart_pending).toBe(true);

  // Once generation 21 survives restart, update clears both pending markers cleanly.
  seedBazarrConfig(
    rollbackDir,
    `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 21\n`,
  );
  const origFetchRollback = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as any;
  try {
    const { deps: rollbackOkDeps } = makeDeps();
    await silently(() => runUpdate(rollbackDir, rollbackOkDeps));
  } finally {
    globalThis.fetch = origFetchRollback;
  }
  expect(readState(rollbackDir)?.bazarr_restart_pending).toBeUndefined();
  expect(readState(rollbackDir)?.bazarr_restart_expected_session_generation).toBeUndefined();
  expect(readState(rollbackDir)?.bazarr_session_generation).toBe(21);

  // 4c. Clearing bazarr_restart_pending preserves the maximum of durable
  // bazarr_session_generation, pending bazarr_restart_expected_session_generation,
  // and verified on-disk auth.session_generation (both safe ints and bigints).
  const promoteDir = makeInstallDir(true, false);
  writeAdminCredentials(promoteDir, "admin", "AdminPass123!");
  seedBazarrConfig(
    promoteDir,
    `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 50\n`,
  );
  writeState(promoteDir, {
    ...VALID_STATE,
    install_dir: promoteDir,
    services_enabled: ["bazarr", "flaresolverr"],
    api_keys: { bazarr: "BZKEY" },
    bazarr_restart_pending: true,
    bazarr_restart_expected_auth_type: "form",
    bazarr_restart_expected_session_generation: 50,
    bazarr_session_generation: 20,
    install_completed_at: "2026-12-19T00:00:00.000Z",
  });
  const origFetchPromote = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as any;
  try {
    const { deps: promoteDeps } = makeDeps();
    await silently(() => runUpdate(promoteDir, promoteDeps));
    expect(readState(promoteDir)?.bazarr_restart_pending).toBeUndefined();
    expect(readState(promoteDir)?.bazarr_restart_expected_session_generation).toBeUndefined();
    expect(readState(promoteDir)?.bazarr_session_generation).toBe(50);

    // Also preserves bigint generations > Number.MAX_SAFE_INTEGER losslessly
    // when the verified on-disk generation exceeds the pending marker.
    const bigPendingGen = "9007199254740995";
    const bigDiskGen = "9007199254740999";
    seedBazarrConfig(
      promoteDir,
      `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: ${bigDiskGen}\n`,
    );
    writeState(promoteDir, {
      ...VALID_STATE,
      install_dir: promoteDir,
      services_enabled: ["bazarr", "flaresolverr"],
      api_keys: { bazarr: "BZKEY" },
      bazarr_restart_pending: true,
      bazarr_restart_expected_auth_type: "form",
      bazarr_restart_expected_session_generation: bigPendingGen,
      bazarr_session_generation: 20,
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    const { deps: bigPromoteDeps } = makeDeps();
    await silently(() => runUpdate(promoteDir, bigPromoteDeps));
    expect(readState(promoteDir)?.bazarr_restart_pending).toBeUndefined();
    expect(readState(promoteDir)?.bazarr_restart_expected_session_generation).toBeUndefined();
    expect(readState(promoteDir)?.bazarr_session_generation).toBe(bigDiskGen);

    // 4d. If a higher generation (100) is verified before restart and Bazarr+
    // flushes back to the lower pending threshold (50) during restart (keeping
    // matching credentials), update rejects the regression, keeps
    // bazarr_restart_pending set, and durably preserves 100 in state.json.
    seedBazarrConfig(
      promoteDir,
      `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 100\n`,
    );
    writeState(promoteDir, {
      ...VALID_STATE,
      install_dir: promoteDir,
      services_enabled: ["bazarr", "flaresolverr"],
      api_keys: { bazarr: "BZKEY" },
      bazarr_restart_pending: true,
      bazarr_restart_expected_auth_type: "form",
      bazarr_restart_expected_session_generation: 50,
      bazarr_session_generation: 20,
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    const { deps: midRestartDropDeps } = makeDeps({
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv.includes("restart") && argv.includes("bazarr")) {
          seedBazarrConfig(
            promoteDir,
            `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 50\n`,
          );
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(silently(() => runUpdate(promoteDir, midRestartDropDeps))).rejects.toThrow(
      /overwritten during restart/i,
    );
    expect(readState(promoteDir)?.bazarr_restart_pending).toBe(true);
    expect(readState(promoteDir)?.bazarr_session_generation).toBe(100);
    expect(readState(promoteDir)?.bazarr_restart_expected_session_generation).toBe(100);

    // Retrying `arrstack update` without fixing the rolled-back config.yaml (50)
    // must abort at pre-deploy with ZERO Docker or Compose calls (including
    // captureImages, execFn, and streaming build/pull/up).
    let retryDockerCalls = 0;
    let retryCaptureCalls = 0;
    const { deps: retryAfterDropDeps, calls: retryAfterDropCalls } = makeDeps({
      captureImages: async () => {
        retryCaptureCalls += 1;
        return new Map();
      },
      execFn: async () => {
        retryDockerCalls += 1;
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(silently(() => runUpdate(promoteDir, retryAfterDropDeps))).rejects.toThrow(
      /session_generation.*install --resume/i,
    );
    expect(retryDockerCalls).toBe(0);
    expect(retryCaptureCalls).toBe(0);
    expect(retryAfterDropCalls).toHaveLength(0);
    expect(readState(promoteDir)?.bazarr_restart_pending).toBe(true);
    expect(readState(promoteDir)?.bazarr_session_generation).toBe(100);
    expect(readState(promoteDir)?.bazarr_restart_expected_session_generation).toBe(100);

    // 4g. If pre-deploy verifies generation 100 (above durable 20 / pending 50),
    // then `docker compose up -d` fails while Bazarr+ flushes generation 50 back
    // to disk, state.json must already durably preserve 100 in both
    // bazarr_session_generation and bazarr_restart_expected_session_generation.
    const failedUpDir = makeInstallDir(true, false);
    writeAdminCredentials(failedUpDir, "admin", "AdminPass123!");
    seedBazarrConfig(
      failedUpDir,
      `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 100\n`,
    );
    writeState(failedUpDir, {
      ...VALID_STATE,
      install_dir: failedUpDir,
      services_enabled: ["bazarr", "flaresolverr"],
      api_keys: { bazarr: "BZKEY" },
      bazarr_restart_pending: true,
      bazarr_restart_expected_auth_type: "form",
      bazarr_restart_expected_session_generation: 50,
      bazarr_session_generation: 20,
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    const { deps: failedUpDeps } = makeDeps({
      runStreaming: async (argv) => {
        if (argv.includes("up")) {
          seedBazarrConfig(
            failedUpDir,
            `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 50\n`,
          );
          return { ok: false, code: 1 };
        }
        return { ok: true, code: 0 };
      },
    });
    await expect(silently(() => runUpdate(failedUpDir, failedUpDeps))).rejects.toThrow(
      /docker compose up failed/i,
    );
    expect(readState(failedUpDir)?.bazarr_restart_pending).toBe(true);
    expect(readState(failedUpDir)?.bazarr_session_generation).toBe(100);
    expect(readState(failedUpDir)?.bazarr_restart_expected_session_generation).toBe(100);

    // 4h. Same pre-deploy promotion survives a failed Caddy recreate after `up`.
    const failedCaddyDir = makeInstallDir(true, false);
    writeAdminCredentials(failedCaddyDir, "admin", "AdminPass123!");
    writeFileSync(join(failedCaddyDir, "Caddyfile"), "# stale caddyfile\n");
    seedBazarrConfig(
      failedCaddyDir,
      `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 100\n`,
    );
    writeState(failedCaddyDir, {
      ...VALID_STATE,
      install_dir: failedCaddyDir,
      services_enabled: ["caddy", "bazarr", "flaresolverr"],
      local_dns: { enabled: true, tld: "home" },
      api_keys: { bazarr: "BZKEY" },
      bazarr_restart_pending: true,
      bazarr_restart_expected_auth_type: "form",
      bazarr_restart_expected_session_generation: 50,
      bazarr_session_generation: 20,
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    const { deps: failedCaddyDeps } = makeDeps({
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv.includes("--force-recreate") && argv.includes("caddy")) {
          return { ok: false, code: 1, stdout: "", stderr: "caddy failed" };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(silently(() => runUpdate(failedCaddyDir, failedCaddyDeps))).rejects.toThrow(
      /failed to recreate caddy/i,
    );
    expect(readState(failedCaddyDir)?.caddy_recreate_pending).toBe(true);
    expect(readState(failedCaddyDir)?.bazarr_restart_pending).toBe(true);
    expect(readState(failedCaddyDir)?.bazarr_session_generation).toBe(100);
    expect(readState(failedCaddyDir)?.bazarr_restart_expected_session_generation).toBe(100);

    // 4e. On the recreatedDuringUp branch (StartedAt >= upStartedAtMs), update
    // clears bazarr_restart_pending without restarting and promotes the higher
    // verified on-disk generation (100) over both durable (20) and pending (50).
    seedBazarrConfig(
      promoteDir,
      `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 100\n`,
    );
    writeState(promoteDir, {
      ...VALID_STATE,
      install_dir: promoteDir,
      services_enabled: ["bazarr", "flaresolverr"],
      api_keys: { bazarr: "BZKEY" },
      bazarr_restart_pending: true,
      bazarr_restart_expected_auth_type: "form",
      bazarr_restart_expected_session_generation: 50,
      bazarr_session_generation: 20,
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    let recreatedClock = 1_800_000_000_000;
    const { deps: recreatedPromoteDeps } = makeDeps({
      now: () => {
        recreatedClock += 1_000;
        return recreatedClock;
      },
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
          return { ok: true, code: 0, stdout: "bz-recreated-cid\n", stderr: "" };
        }
        if (argv.includes("inspect") && argv.includes("bz-recreated-cid")) {
          return {
            ok: true,
            code: 0,
            stdout: `${new Date(recreatedClock + 60_000).toISOString()}\n`,
            stderr: "",
          };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await silently(() => runUpdate(promoteDir, recreatedPromoteDeps));
    expect(readState(promoteDir)?.bazarr_restart_pending).toBeUndefined();
    expect(readState(promoteDir)?.bazarr_restart_expected_session_generation).toBeUndefined();
    expect(readState(promoteDir)?.bazarr_session_generation).toBe(100);

    // 4f. When Bazarr+ is no longer in services_enabled, clearing a stale
    // bazarr_restart_pending still folds the higher pending generation (50) into
    // durable bazarr_session_generation (20 -> 50).
    const disabledPromoteDir = makeInstallDir(true, false);
    writeState(disabledPromoteDir, {
      ...VALID_STATE,
      install_dir: disabledPromoteDir,
      services_enabled: ["sonarr"],
      api_keys: { sonarr: "SONARRKEY" },
      bazarr_restart_pending: true,
      bazarr_restart_expected_auth_type: "form",
      bazarr_restart_expected_session_generation: 50,
      bazarr_session_generation: 20,
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    const { deps: disabledPromoteDeps } = makeDeps();
    await silently(() => runUpdate(disabledPromoteDir, disabledPromoteDeps));
    expect(readState(disabledPromoteDir)?.bazarr_restart_pending).toBeUndefined();
    expect(readState(disabledPromoteDir)?.bazarr_restart_expected_session_generation).toBeUndefined();
    expect(readState(disabledPromoteDir)?.bazarr_session_generation).toBe(50);

    // 4i. Ordinary updates (NO bazarr_restart_pending) promote durable
    // bazarr_session_generation both pre-deploy (20 -> 25) and post-deploy when
    // Bazarr+ advances config.yaml during `compose up` (25 -> 30).
    const ordinaryPromoteDir = makeInstallDir(true, false);
    seedBazarrConfig(
      ordinaryPromoteDir,
      `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 25\n`,
    );
    writeState(ordinaryPromoteDir, {
      ...VALID_STATE,
      install_dir: ordinaryPromoteDir,
      services_enabled: ["bazarr", "flaresolverr"],
      api_keys: { bazarr: "BZKEY" },
      bazarr_session_generation: 20,
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    const { deps: ordinaryPromoteDeps } = makeDeps({
      runStreaming: async (argv) => {
        if (argv.includes("up")) {
          // Verify pre-deploy already persisted 25, then advance on-disk to 30.
          expect(readState(ordinaryPromoteDir)?.bazarr_session_generation).toBe(25);
          seedBazarrConfig(
            ordinaryPromoteDir,
            `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 30\n`,
          );
        }
        return { ok: true, code: 0 };
      },
    });
    await silently(() => runUpdate(ordinaryPromoteDir, ordinaryPromoteDeps));
    expect(readState(ordinaryPromoteDir)?.bazarr_session_generation).toBe(30);
    expect(readState(ordinaryPromoteDir)?.bazarr_restart_pending).toBeUndefined();

    // 4j. On the recreatedDuringUp branch, if a concurrent settings flush drops
    // config.yaml from generation 100 to 50 during `docker inspect`, update must
    // verify AFTER inspect, reject the drop, keep pending set, and preserve 100.
    const inspectRaceDir = makeInstallDir(true, false);
    writeAdminCredentials(inspectRaceDir, "admin", "AdminPass123!");
    seedBazarrConfig(
      inspectRaceDir,
      `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 100\n`,
    );
    writeState(inspectRaceDir, {
      ...VALID_STATE,
      install_dir: inspectRaceDir,
      services_enabled: ["bazarr", "flaresolverr"],
      api_keys: { bazarr: "BZKEY" },
      bazarr_restart_pending: true,
      bazarr_restart_expected_auth_type: "form",
      bazarr_restart_expected_session_generation: 50,
      bazarr_session_generation: 20,
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    let raceClock = 1_800_000_000_000;
    const { deps: inspectRaceDeps } = makeDeps({
      now: () => {
        raceClock += 1_000;
        return raceClock;
      },
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
          return { ok: true, code: 0, stdout: "bz-race-cid\n", stderr: "" };
        }
        if (argv.includes("inspect") && argv.includes("bz-race-cid")) {
          seedBazarrConfig(
            inspectRaceDir,
            `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 50\n`,
          );
          return {
            ok: true,
            code: 0,
            stdout: `${new Date(raceClock + 60_000).toISOString()}\n`,
            stderr: "",
          };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(silently(() => runUpdate(inspectRaceDir, inspectRaceDeps))).rejects.toThrow(
      /session_generation.*install --resume/i,
    );
    expect(readState(inspectRaceDir)?.bazarr_restart_pending).toBe(true);
    expect(readState(inspectRaceDir)?.bazarr_session_generation).toBe(100);
    expect(readState(inspectRaceDir)?.bazarr_restart_expected_session_generation).toBe(100);

    // 4k. Pre-deploy generation promotion runs BEFORE API-key validation so even
    // an invalid API-key abort preserves an already-verified higher generation,
    // and disabled-auth (`auth.type: null`) failing `up` promotes durable
    // generation while keeping bazarr_restart_expected_session_generation unset.
    const apiKeyFailPromoteDir = makeInstallDir(true, false);
    writeAdminCredentials(apiKeyFailPromoteDir, "admin", "AdminPass123!");
    seedBazarrConfig(
      apiKeyFailPromoteDir,
      `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: "  padded-key  "\n  session_generation: 100\n`,
    );
    writeState(apiKeyFailPromoteDir, {
      ...VALID_STATE,
      install_dir: apiKeyFailPromoteDir,
      services_enabled: ["bazarr", "flaresolverr"],
      api_keys: { bazarr: "BZKEY" },
      bazarr_restart_pending: true,
      bazarr_restart_expected_auth_type: "form",
      bazarr_restart_expected_session_generation: 50,
      bazarr_session_generation: 20,
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    const { deps: apiKeyFailPromoteDeps } = makeDeps();
    await expect(silently(() => runUpdate(apiKeyFailPromoteDir, apiKeyFailPromoteDeps))).rejects.toThrow(
      /X-API-KEY/i,
    );
    expect(readState(apiKeyFailPromoteDir)?.bazarr_session_generation).toBe(100);
    expect(readState(apiKeyFailPromoteDir)?.bazarr_restart_expected_session_generation).toBe(100);

    const nullAuthFailUpDir = makeInstallDir(true, false);
    writeAdminCredentials(nullAuthFailUpDir, "admin", "AdminPass123!");
    seedBazarrConfig(
      nullAuthFailUpDir,
      `auth:\n  type: null\n  apikey: BZKEY\n  session_generation: 100\n`,
    );
    writeState(nullAuthFailUpDir, {
      ...VALID_STATE,
      install_dir: nullAuthFailUpDir,
      services_enabled: ["bazarr", "flaresolverr"],
      api_keys: { bazarr: "BZKEY" },
      bazarr_restart_pending: true,
      bazarr_restart_expected_auth_type: null,
      bazarr_session_generation: 20,
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    const { deps: nullAuthFailUpDeps } = makeDeps({
      runStreaming: async (argv) => (argv.includes("up") ? { ok: false, code: 1 } : { ok: true, code: 0 }),
    });
    await expect(silently(() => runUpdate(nullAuthFailUpDir, nullAuthFailUpDeps))).rejects.toThrow(
      /docker compose up failed/i,
    );
    expect(readState(nullAuthFailUpDir)?.bazarr_session_generation).toBe(100);
    expect(readState(nullAuthFailUpDir)?.bazarr_restart_expected_session_generation).toBeUndefined();

    // 4l. Pending update starting at generation 50 (pre-deploy): `compose up`
    // advances matching config.yaml to 100 (observed on first post-deploy read),
    // then `docker inspect` observes a concurrent flush back to 50 alongside a
    // fresh container StartedAt. Update must reject the drop, keep pending set,
    // and durably preserve 100 in both generation fields.
    const postUpInspectRaceDir = makeInstallDir(true, false);
    writeAdminCredentials(postUpInspectRaceDir, "admin", "AdminPass123!");
    seedBazarrConfig(
      postUpInspectRaceDir,
      `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 50\n`,
    );
    writeState(postUpInspectRaceDir, {
      ...VALID_STATE,
      install_dir: postUpInspectRaceDir,
      services_enabled: ["bazarr", "flaresolverr"],
      api_keys: { bazarr: "BZKEY" },
      bazarr_restart_pending: true,
      bazarr_restart_expected_auth_type: "form",
      bazarr_restart_expected_session_generation: 50,
      bazarr_session_generation: 20,
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    let postUpRaceClock = 1_800_000_000_000;
    const { deps: postUpInspectRaceDeps } = makeDeps({
      now: () => {
        postUpRaceClock += 1_000;
        return postUpRaceClock;
      },
      runStreaming: async (argv) => {
        if (argv.includes("up")) {
          seedBazarrConfig(
            postUpInspectRaceDir,
            `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 100\n`,
          );
        }
        return { ok: true, code: 0 };
      },
      execFn: async (cmd) => {
        const argv = Array.isArray(cmd) ? cmd : [cmd];
        if (argv.includes("config") && argv.includes("--format")) {
          return { ok: true, code: 0, stdout: JSON.stringify({ name: "arrstack" }), stderr: "" };
        }
        if (argv.includes("ps") && argv.includes("-q") && argv.includes("bazarr")) {
          return { ok: true, code: 0, stdout: "bz-postup-race-cid\n", stderr: "" };
        }
        if (argv.includes("inspect") && argv.includes("bz-postup-race-cid")) {
          seedBazarrConfig(
            postUpInspectRaceDir,
            `auth:\n  type: form\n  username: "admin"\n  password: "${matchingHash}"\n  apikey: BZKEY\n  session_generation: 50\n`,
          );
          return {
            ok: true,
            code: 0,
            stdout: `${new Date(postUpRaceClock + 60_000).toISOString()}\n`,
            stderr: "",
          };
        }
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(
      silently(() => runUpdate(postUpInspectRaceDir, postUpInspectRaceDeps)),
    ).rejects.toThrow(/session_generation.*install --resume/i);
    expect(readState(postUpInspectRaceDir)?.bazarr_restart_pending).toBe(true);
    expect(readState(postUpInspectRaceDir)?.bazarr_session_generation).toBe(100);
    expect(readState(postUpInspectRaceDir)?.bazarr_restart_expected_session_generation).toBe(100);
  } finally {
    globalThis.fetch = origFetchPromote;
  }

  // 5. Padded, whitespace-only, NBSP, or non-string HTTP-header-incompatible auth.apikey in
  // config.yaml aborts BEFORE any Docker calls with an actionable rotation diagnostic,
  // leaving config.yaml untouched.
  for (const invalidApiKeyYaml of [
    'auth:\n  type: form\n  apikey: "  padded-key  "\n',
    'auth:\n  type: form\n  apikey: "   "\n',
    'auth:\n  type: form\n  apikey: "\u00a0"\n',
    'auth:\n  type: form\n  apikey: " enc:v1:abc"\n',
    'auth:\n  type: form\n  apikey: "enc:v2:bad "\n',
    'auth:\n  type: form\n  apikey: "@int"\n',
    'auth:\n  type: form\n  apikey: "@integer"\n',
    'auth:\n  type: form\n  apikey: "@stranger"\n',
    'auth:\n  type: form\n  apikey: "@nullify"\n',
    "auth:\n  type: form\n  apikey: 0b1101\n",
    "auth:\n  type: form\n  apikey: 1_000\n",
    "auth:\n  type: form\n  apikey: 2026-01-01\n",
    "auth:\n  type: form\n  apikey: !!int 123\n",
  ]) {
    const paddedKeyDir = makeInstallDir(true, false);
    seedBazarrConfig(paddedKeyDir, invalidApiKeyYaml);
    writeState(paddedKeyDir, {
      ...VALID_STATE,
      install_dir: paddedKeyDir,
      services_enabled: ["bazarr", "flaresolverr"],
      api_keys: { bazarr: "stored-key" },
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    let paddedKeyDockerCalls = 0;
    const { deps: paddedKeyDeps } = makeDeps({
      captureImages: async () => {
        paddedKeyDockerCalls += 1;
        return new Map();
      },
      runStreaming: async () => {
        paddedKeyDockerCalls += 1;
        return { ok: true, code: 0 };
      },
      execFn: async () => {
        paddedKeyDockerCalls += 1;
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(silently(() => runUpdate(paddedKeyDir, paddedKeyDeps))).rejects.toThrow(
      /X-API-KEY HTTP header.*32-character hex/i,
    );
    expect(paddedKeyDockerCalls).toBe(0);
    expect(
      readFileSync(join(paddedKeyDir, "config", "bazarr", "config", "config.yaml"), "utf-8"),
    ).toBe(invalidApiKeyYaml);
  }

  // 6. Plaintext directive usernames (`@int`, `@integer`) and dotted/dunder top-level
  // Dynaconf overrides (`auth.type: null`, `auth__type: null`) abort runUpdate BEFORE any Docker calls.
  for (const [badAuthYaml, expectedRe] of [
    [
      'auth:\n  type: form\n  username: "@int"\n  password: hash\n  apikey: abc\n',
      /Dynaconf conversion directive/i,
    ],
    [
      "auth:\n  type: form\n  username: admin\n  password: hash\n  apikey: abc\nauth.type: null\n",
      /conflicting top-level key\(s\).*auth\.type/i,
    ],
    [
      "auth:\n  type: form\n  username: admin\n  password: hash\n  apikey: abc\nauth__type: null\n",
      /conflicting top-level key\(s\).*auth__type/i,
    ],
    [
      "auth:\n  type: form\n  username: *missing\n  apikey: abc\n",
      /not valid YAML/i,
    ],
    [
      "auth:\n  type: form\n  <<: 123\n",
      /not valid YAML/i,
    ],
    [
      "auth:\n  type: 123\n  apikey: abc\n",
      /invalid auth\.type \(123\)/i,
    ],
    [
      'auth:\n  type: form\n  apikey: abc\ngeneral:\n  flask_secret_key: "@integer"\n',
      /general\.flask_secret_key.*Dynaconf conversion directive/i,
    ],
    [
      "auth:\n  type: !custom form\n  apikey: abc\n",
      /unsupported YAML tag \(!custom\)/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!int bad\n",
      /invalid !!int scalar/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\ngeneral:\n  secrets_encryption_key: 123\n",
      /non-string general\.secrets_encryption_key/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!binary YQ\n",
      /invalid !!binary scalar/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!pairs [one]\n",
      /invalid tag:yaml\.org,2002:pairs/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: 2026-02-31\n",
      /invalid timestamp/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: =\n",
      /unquoted '='/i,
    ],
    [
      "auth:\n  type: form\n  apikey: <<\n",
      /unquoted '<<'/i,
    ],
    [
      "auth:\n  apikey: abc\n  !!str <<: {type: form}\n",
      /missing an explicit auth\.type/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!pairs [{}]\n",
      /invalid tag:yaml\.org,2002:pairs/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!bool |\n    no\n",
      /invalid !!bool scalar/i,
    ],
    [
      "auth:\n  type: !!binary form\n  apikey: abc\n",
      /invalid auth\.type/i,
    ],
    [
      "auth:\n  !!binary type: form\n  apikey: abc\n",
      /non-string explicitly tagged key/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!omap [{1: a}, {true: b}]\n",
      /duplicate key in !!omap/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!omap [{1e21: a}, {1000000000000000000000: b}]\n",
      /duplicate key in !!omap/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!omap [{<<: {a: b}}]\n",
      /unquoted merge key/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!pairs [{<<: {a: b}}]\n",
      /unquoted merge key/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!pairs\n    -\n",
      /invalid tag:yaml\.org,2002:pairs/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!timestamp 0001-01-01T00:00:00+01:00\n",
      /invalid !!timestamp scalar/i,
    ],
    [
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: 2026-01-01T23:59:59.9999999Z\n",
      /invalid timestamp/i,
    ],
  ] as const) {
    const badAuthDir = makeInstallDir(true, false);
    seedBazarrConfig(badAuthDir, badAuthYaml);
    writeState(badAuthDir, {
      ...VALID_STATE,
      install_dir: badAuthDir,
      services_enabled: ["bazarr", "flaresolverr"],
      api_keys: { bazarr: "abc" },
      install_completed_at: "2026-12-19T00:00:00.000Z",
    });
    let badAuthDockerCalls = 0;
    const { deps: badAuthDeps } = makeDeps({
      captureImages: async () => {
        badAuthDockerCalls += 1;
        return new Map();
      },
      runStreaming: async () => {
        badAuthDockerCalls += 1;
        return { ok: true, code: 0 };
      },
      execFn: async () => {
        badAuthDockerCalls += 1;
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(silently(() => runUpdate(badAuthDir, badAuthDeps))).rejects.toThrow(expectedRe);
    expect(badAuthDockerCalls).toBe(0);
  }
});
