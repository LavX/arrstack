import { describe, expect, test } from "bun:test";
import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import YAML from "yaml";
import { renderServarrConfig } from "../../src/renderer/servarr-config";
import {
  renderBazarrConfig,
  mergeBazarrConfig,
  findConflictingBazarrSections,
  isDynaconfConverterDirective,
  isHttpHeaderSafeBazarrApiKey,
  readExistingBazarrApiKey,
  readExistingBazarrAuthType,
  readExistingBazarrFlaskSecret,
  readExistingBazarrSessionGeneration,
  validateBazarrAuthConfig,
  validateBazarrYamlForDynaconf,
  validateExistingBazarrApiKeyForHttp,
  bazarrConfigMatchesPasswordHash,
  bazarrConfigMatchesAdminPassword,
} from "../../src/renderer/bazarr-config";
import { ADMIN_USERNAME_RE } from "../../src/state/schema";
import { bazarrPbkdf2Hash, verifyBazarrPbkdf2Hash } from "../../src/auth/hash";
import { renderQbitConfig } from "../../src/renderer/qbit-config";
import { renderRecyclarrConfig } from "../../src/renderer/recyclarr-config";
import { renderJellyfinEncoding } from "../../src/renderer/jellyfin-encoding";
import { renderFirstRun } from "../../src/renderer/first-run";
import { renderDnsmasqConf } from "../../src/renderer/dnsmasq";
import { getServicesByIds } from "../../src/catalog";

describe("servarr-config.xml", () => {
  test("contains the API key", () => {
    const output = renderServarrConfig({ apiKey: "test-api-key-123" });
    expect(output).toContain("<ApiKey>test-api-key-123</ApiKey>");
  });

  test("has AuthenticationMethod Forms", () => {
    const output = renderServarrConfig({ apiKey: "key" });
    expect(output).toContain("<AuthenticationMethod>Forms</AuthenticationMethod>");
  });

  test("AuthenticationRequired is Enabled — admin is seeded post-boot via API", () => {
    const output = renderServarrConfig({ apiKey: "key" });
    expect(output).toContain("<AuthenticationRequired>Enabled</AuthenticationRequired>");
  });
});

describe("bazarr config.yaml", () => {
  const opts = {
    username: "admin",
    passwordHash: "pbkdf2:deadbeef:cafef00d",
    bazarrApiKey: "bazarr-key",
    flaskSecretKey: "flask-secret",
    sonarrApiKey: "sonarr-key",
    radarrApiKey: "radarr-key",
  };

  test("contains auth section with username and pbkdf2 password", () => {
    const output = renderBazarrConfig(opts);
    expect(output).toContain('username: "admin"');
    expect(output).toContain('password: "pbkdf2:deadbeef:cafef00d"');
  });

  test("use_sonarr and use_radarr are true", () => {
    const output = renderBazarrConfig(opts);
    expect(output).toContain("use_sonarr: true");
    expect(output).toContain("use_radarr: true");
  });

  test("sonarr section has correct ip and port", () => {
    const output = renderBazarrConfig(opts);
    expect(output).toContain("ip: sonarr");
    expect(output).toContain("port: 8989");
  });

  test("radarr section has correct ip and port", () => {
    const output = renderBazarrConfig(opts);
    expect(output).toContain("ip: radarr");
    expect(output).toContain("port: 7878");
  });

  test("enabled subtitle providers are the migrated set (no podnapisi)", () => {
    const output = renderBazarrConfig(opts);
    expect(output).toContain("opensubtitles");
    expect(output).toContain("embeddedsubtitles");
    expect(output).toContain("yifysubtitles");
    // podnapisi is dead and not in the Provider Hub catalog; dropped.
    expect(output).not.toContain("podnapisi");
  });

  test("config drops the standalone opensubtitles scraper block", () => {
    const output = renderBazarrConfig(opts);
    expect(output).not.toContain("scraper_service_url");
    expect(output).not.toContain("use_web_scraper");
  });

  test("trusts only loopback 127.0.0.1 (supervisor) so LAN clients cannot spoof X-Forwarded-For", () => {
    const output = renderBazarrConfig(opts);
    expect(output).toContain("trusted_proxy: '127.0.0.1'");
    expect(output).not.toContain("192.168.0.0/16");
    expect(output).not.toContain("10.0.0.0/8");
  });

  test("mergeBazarrConfig preserves secrets_encryption_key, user provider credentials, and custom trusted_proxy", () => {
    const existing = [
      "auth:",
      "  apikey: existing-bazarr-key",
      "  type: form",
      "  username: customuser",
      "  password: pbkdf2:1111:2222",
      "general:",
      "  secrets_encryption_key: fernet-master-key-xyz",
      "  flask_secret_key: existing-flask",
      "  trusted_proxy: '127.0.0.1,172.18.0.2'",
      "  enabled_providers:",
      "    - opensubtitlescom",
      "opensubtitlescom:",
      "  username: my-os-user",
      "  password: my-os-password",
      "sonarr:",
      "  apikey: old-sonarr-key",
      "  ip: sonarr",
      "  port: 8989",
    ].join("\n");

    const merged = mergeBazarrConfig(existing, opts);
    expect(merged).toContain('secrets_encryption_key: "fernet-master-key-xyz"');
    expect(merged).toContain('apikey: "existing-bazarr-key"');
    expect(merged).toContain('flask_secret_key: "existing-flask"');
    expect(merged).toContain("trusted_proxy: '127.0.0.1,172.18.0.2'");
    expect(merged).toContain("my-os-user");
    expect(merged).toContain("my-os-password");
    // Missing radarr block is filled in cleanly without clobbering existing settings.
    expect(merged).toContain('apikey: "radarr-key"');
  });

  test("readExistingBazarrApiKey reads auth.apikey specifically even when sonarr.apikey appears first", () => {
    const yaml = "sonarr:\n  apikey: wrong-sonarr\nauth:\n  apikey: right-bazarr\n";
    expect(readExistingBazarrApiKey(yaml)).toBe("right-bazarr");
  });

  test("readExistingBazarrApiKey ignores Bazarr+ 2.8+ enc:v1:... ciphertext", () => {
    const yaml = "auth:\n  apikey: enc:v1:gAAAAABencryptedvalue\n";
    expect(readExistingBazarrApiKey(yaml)).toBeUndefined();
  });

  test("mergeBazarrConfig preserves explicit auth.type: null (disabled auth) even when syncCredentials is true", () => {
    const existing = [
      "auth:",
      "  apikey: existing-key",
      "  type: null",
      "  username: ''",
      "  password: ''",
      "general:",
      "  secrets_encryption_key: fernet-xyz",
    ].join("\n");
    const merged = mergeBazarrConfig(existing, opts, { syncCredentials: true });
    expect(merged).toContain("type: null");
    expect(merged).not.toContain("type: form");
    expect(merged).not.toContain("pbkdf2:deadbeef:cafef00d");
  });

  test("mergeBazarrConfig syncs admin password and force-replaces encrypted apikey when requested", () => {
    const existing = [
      "auth:",
      "  apikey: enc:v1:ciphertext",
      "  type: form",
      "  username: admin",
      "  password: enc:v1:oldhash",
      "general:",
      "  secrets_encryption_key: fernet-xyz",
    ].join("\n");
    const merged = mergeBazarrConfig(existing, opts, {
      forceApiKey: true,
      syncCredentials: true,
    });
    expect(merged).toContain('apikey: "bazarr-key"');
    expect(merged).toContain('password: "pbkdf2:deadbeef:cafef00d"');
    expect(merged).toContain('secrets_encryption_key: "fernet-xyz"');
  });

  test("decrypts Bazarr+ 2.8+ Fernet enc:v1: auth.apikey using general.secrets_encryption_key", () => {
    // Generated with Python cryptography.fernet.Fernet using Bazarr+'s exact KDF:
    // master = "test-master-key-for-bazarr-283", plaintext = "user-rotated-api-key-9876543210".
    const fernetToken =
      "enc:v1:gAAAAABrJ9ltT3o92aJaZZGmYy3LlkC2EXw1ax78e7CKVBNos8Rx8IXgpHskrnESgygna_2Cto3UCmLcASv17UkNTKIOwdgNBXAaA389N_0dZMlw041nxPk=";
    const yaml = [
      "auth:",
      `  apikey: ${fernetToken}`,
      "general:",
      "  secrets_encryption_key: test-master-key-for-bazarr-283",
      "",
    ].join("\n");
    expect(readExistingBazarrApiKey(yaml)).toBe("user-rotated-api-key-9876543210");

    // Wrong master key -> undefined (never returns raw ciphertext).
    const wrongMaster = yaml.replace(
      "test-master-key-for-bazarr-283",
      "different-master-key",
    );
    expect(readExistingBazarrApiKey(wrongMaster)).toBeUndefined();

    // Tampered token (both real HMAC byte flip and non-canonical padding bit) -> undefined.
    const tampered = yaml.replace("41nxPk=", "41nxAk=");
    expect(readExistingBazarrApiKey(tampered)).toBeUndefined();
    const tamperedPad = yaml.replace("41nxPk=", "41nxPl=");
    expect(readExistingBazarrApiKey(tamperedPad)).toBeUndefined();

    // Legacy URLSafeSerializer payload -> undefined.
    const legacy = [
      "auth:",
      "  apikey: enc:v1:eyJzZWNyZXQiOiJmb28ifQ.deadbeef",
      "general:",
      "  secrets_encryption_key: test-master-key-for-bazarr-283",
    ].join("\n");
    expect(readExistingBazarrApiKey(legacy)).toBeUndefined();

    // readExistingBazarrFlaskSecret decrypts enc:v1:... using general.secrets_encryption_key,
    // preserves plaintext values, and never returns raw ciphertext on failure.
    const flaskEncrypted = [
      "general:",
      `  flask_secret_key: ${fernetToken}`,
      "  secrets_encryption_key: test-master-key-for-bazarr-283",
    ].join("\n");
    expect(readExistingBazarrFlaskSecret(flaskEncrypted)).toBe("user-rotated-api-key-9876543210");
    expect(
      readExistingBazarrFlaskSecret("general:\n  flask_secret_key: plain-flask-secret\n"),
    ).toBe("plain-flask-secret");
    expect(
      readExistingBazarrFlaskSecret(`general:\n  flask_secret_key: ${fernetToken}\n`),
    ).toBeUndefined();
    expect(
      readExistingBazarrFlaskSecret(
        flaskEncrypted.replace("test-master-key-for-bazarr-283", "wrong-key"),
      ),
    ).toBeUndefined();

    // mergeBazarrConfig replaces enc:v1:... flask_secret_key with opts.flaskSecretKey
    // (recovered plaintext or newly generated fallback) while keeping valid plaintext.
    const mergedRecovered = mergeBazarrConfig(flaskEncrypted, {
      ...opts,
      flaskSecretKey: readExistingBazarrFlaskSecret(flaskEncrypted)!,
    });
    expect(mergedRecovered).toContain('flask_secret_key: "user-rotated-api-key-9876543210"');
    expect(mergedRecovered).not.toContain(fernetToken);

    const mergedFallback = mergeBazarrConfig(
      flaskEncrypted.replace("test-master-key-for-bazarr-283", "wrong-key"),
      { ...opts, flaskSecretKey: "fresh-plaintext-flask-secret" },
    );
    expect(mergedFallback).toContain('flask_secret_key: "fresh-plaintext-flask-secret"');
    expect(mergedFallback).not.toContain("enc:v1:");

    const mergedPlain = mergeBazarrConfig("general:\n  flask_secret_key: keep-my-plain-secret\n", {
      ...opts,
      flaskSecretKey: "other-secret",
    });
    expect(mergedPlain).toContain('flask_secret_key: "keep-my-plain-secret"');

    // Reader and merge agree byte-for-byte on padded plaintext, numeric, and whitespace-only values.
    const paddedYaml = "auth:\n  type: form\ngeneral:\n  flask_secret_key: '  key  '\n";
    const paddedRead = readExistingBazarrFlaskSecret(paddedYaml);
    expect(paddedRead).toBe("  key  ");
    const mergedPadded = mergeBazarrConfig(paddedYaml, { ...opts, flaskSecretKey: paddedRead! });
    expect(readExistingBazarrFlaskSecret(mergedPadded)).toBe("  key  ");

    for (const malformedYaml of [
      "auth:\n  type: form\ngeneral:\n  flask_secret_key: 123\n",
      "auth:\n  type: form\ngeneral:\n  flask_secret_key: '   '\n",
      "auth:\n  type: form\ngeneral:\n  flask_secret_key: enc:v1:bad\n",
    ]) {
      expect(readExistingBazarrFlaskSecret(malformedYaml)).toBeUndefined();
      const mergedMalformed = mergeBazarrConfig(malformedYaml, {
        ...opts,
        flaskSecretKey: "resolved-fallback-secret",
      });
      expect(readExistingBazarrFlaskSecret(mergedMalformed)).toBe("resolved-fallback-secret");
      expect(mergedMalformed).toContain('flask_secret_key: "resolved-fallback-secret"');
    }

    // mergeBazarrConfig normalizes invalid explicit auth.type values to "form" and sets credentials,
    // while keeping valid "form", "basic", and deliberate null untouched.
    for (const invalidType of ["bogus", "Form", "''", "true"]) {
      const mergedInvalid = mergeBazarrConfig(`auth:\n  type: ${invalidType}\n`, opts, {
        syncCredentials: true,
      });
      expect(validateBazarrAuthConfig(mergedInvalid).ok).toBe(true);
      expect(YAML.parse(mergedInvalid).auth.type).toBe("form");
      expect(mergedInvalid).toContain('username: "admin"');
      expect(mergedInvalid).toContain('password: "pbkdf2:deadbeef:cafef00d"');
    }
    const mergedNull = mergeBazarrConfig("auth:\n  type: null\n", opts, {
      syncCredentials: true,
    });
    expect(validateBazarrAuthConfig(mergedNull).ok).toBe(true);
    expect(mergedNull).toContain("type: null");
    expect(mergedNull).not.toContain('username: "admin"');

    // auth.session_generation advances whenever (auth.type, auth.username, auth.password)
    // changes (revoking prior signed cookies), and stays unchanged when identity does not change.
    const freshRender = renderBazarrConfig(opts);
    expect(freshRender).toContain("session_generation: 0");

    const rotatedFromZero = mergeBazarrConfig(
      "auth:\n  type: form\n  username: admin\n  password: pbkdf2:old:hash\n  session_generation: 0\n",
      opts,
      { syncCredentials: true },
    );
    expect(rotatedFromZero).toContain("session_generation: 1");

    const rotatedFromFour = mergeBazarrConfig(
      "auth:\n  type: form\n  username: admin\n  password: pbkdf2:old:hash\n  session_generation: 4\n",
      opts,
      { syncCredentials: true },
    );
    expect(rotatedFromFour).toContain("session_generation: 5");

    const unchangedIdentity = mergeBazarrConfig(
      "auth:\n  type: form\n  username: admin\n  password: pbkdf2:deadbeef:cafef00d\n  session_generation: 3\n",
      opts,
      { syncCredentials: false },
    );
    expect(unchangedIdentity).toContain("session_generation: 3");

    const unchangedNullAuth = mergeBazarrConfig(
      "auth:\n  type: null\n  session_generation: 2\n",
      opts,
      { syncCredentials: true },
    );
    expect(unchangedNullAuth).toContain("session_generation: 2");

    // Fresh renderBazarrConfig AND mergeBazarrConfig double-quote and escape all
    // ruamel/Dynaconf tricky scalars: dates, timestamps, underscore ints, binary ints,
    // merge key `=`, DEL/C1 control chars, spaces, digits, `#`, `: `, and newlines.
    const pyProbe = spawnSync("python3", ["-c", "import yaml"], { encoding: "utf-8" });
    const hasPyYaml = pyProbe.status === 0;
    const trickyValues = [
      "2026-12-21",
      "2025-01-01T10:00:00Z",
      "1_000",
      "0b101",
      "=",
      "a\x7fb",
      "  key  ",
      "123",
      "key # suffix",
      "a: b",
      "line1\nline2",
    ];
    for (const tricky of trickyValues) {
      const rendered = renderBazarrConfig({
        ...opts,
        username: tricky,
        flaskSecretKey: tricky,
        sonarrApiKey: tricky,
        radarrApiKey: tricky,
      });
      expect(validateBazarrAuthConfig(rendered).ok).toBe(true);
      expect(readExistingBazarrFlaskSecret(rendered)).toBe(tricky);
      expect(rendered).not.toContain("\x7f");
      const parsedRendered = YAML.parse(rendered);
      expect(parsedRendered.auth.username).toBe(tricky);
      expect(parsedRendered.general.flask_secret_key).toBe(tricky);
      expect(parsedRendered.sonarr.apikey).toBe(tricky);
      expect(parsedRendered.radarr.apikey).toBe(tricky);

      const merged = mergeBazarrConfig(rendered, {
        ...opts,
        username: tricky,
        flaskSecretKey: tricky,
        sonarrApiKey: tricky,
        radarrApiKey: tricky,
      });
      expect(merged).not.toContain("\x7f");
      const parsedMerged = YAML.parse(merged);
      expect(parsedMerged.auth.username).toBe(tricky);
      expect(parsedMerged.general.flask_secret_key).toBe(tricky);
      expect(parsedMerged.sonarr.apikey).toBe(tricky);
      expect(parsedMerged.radarr.apikey).toBe(tricky);

      if (tricky === "2026-12-21") {
        expect(rendered).toContain('username: "2026-12-21"');
        expect(merged).toContain('username: "2026-12-21"');
      }

      // Enforceable Python YAML safe_load check on BOTH fresh and merged output when PyYAML is present.
      if (hasPyYaml) {
        for (const docText of [rendered, merged]) {
          const pyCheck = spawnSync(
            "python3",
            [
              "-c",
              "import sys, yaml, json; d = yaml.safe_load(sys.stdin.read()); assert isinstance(d['auth']['username'], str) and isinstance(d['general']['flask_secret_key'], str); print(json.dumps([d['auth']['username'], d['general']['flask_secret_key']]))",
            ],
            { input: docText, encoding: "utf-8" },
          );
          expect(pyCheck.status, pyCheck.stderr).toBe(0);
          expect(JSON.parse(pyCheck.stdout.trim())).toEqual([tricky, tricky]);
        }
      }
    }

    // AST-preserving merge keeps untouched user sections, floats, comments, and quoted strings intact.
    const preserveInput = [
      "# User header comment",
      "auth:",
      '  apikey: "existing-key"',
      "  type: form",
      '  username: "admin"',
      '  password: "pbkdf2:old:hash"',
      "general:",
      '  flask_secret_key: "keep-flask"',
      "translator:",
      "  openrouter_temperature: 1.0",
      "opensubtitles:",
      '  username: "yes"',
      "custom:",
      "  date_str: '2026-12-21'",
      "",
    ].join("\n");
    const preservedMerged = mergeBazarrConfig(preserveInput, opts, { syncCredentials: true });
    expect(preservedMerged).toContain("# User header comment");
    expect(preservedMerged).toContain("openrouter_temperature: 1");
    expect(preservedMerged).toContain("date_str: '2026-12-21'");
    expect(YAML.parse(preservedMerged).opensubtitles.username).toBe("yes");

    // Simple YAML merge keys (`<<:`) on root or managed sections are expanded cleanly without losing inherited keys.
    const mergedWithAlias = mergeBazarrConfig(
      [
        "defaults: &defs",
        "  trusted_proxy: 10.0.0.1",
        "auth:",
        "  type: form",
        "  apikey: keep-key",
        "general:",
        "  <<: *defs",
        "  flask_secret_key: keep-flask",
        "",
      ].join("\n"),
      opts,
      { syncCredentials: true },
    );
    const parsedAlias = YAML.parse(mergedWithAlias);
    expect(parsedAlias.general.trusted_proxy).toBe("10.0.0.1");
    expect(parsedAlias.general.flask_secret_key).toBe("keep-flask");

    // Dynaconf converter directives are detected and rejected on auth/secret fields.
    for (const dir of ["@int 1", "@none", "@str foo", "@json {}"]) {
      expect(isDynaconfConverterDirective(dir)).toBe(true);
    }
    expect(isDynaconfConverterDirective("normal-secret")).toBe(false);
    expect(validateExistingBazarrApiKeyForHttp('auth:\n  apikey: "@int 1"\n').ok).toBe(false);
    expect(validateExistingBazarrApiKeyForHttp('auth:\n  apikey: "  padded  "\n').ok).toBe(false);
    expect(validateExistingBazarrApiKeyForHttp('auth:\n  apikey: "valid-hex-key-123"\n').ok).toBe(true);

    // Conflicting top-level section keys (uppercase, dotted, dunder) are flagged and rejected.
    expect(findConflictingBazarrSections("AUTH:\n  type: null\nauth:\n  type: form\n")).toEqual(["AUTH"]);
    expect(findConflictingBazarrSections("auth.type: null\nauth:\n  type: form\n")).toEqual(["auth.type"]);
    expect(validateBazarrYamlForDynaconf("AUTH:\n  type: null\n").ok).toBe(false);
    expect(validateBazarrYamlForDynaconf("auth:\n  type: form\n  type: null\n").ok).toBe(false);

    // YAML syntax errors must not leak secret lines in diagnostics.
    const dupSecretRes = validateBazarrYamlForDynaconf(
      'auth:\n  apikey: "SUPER_SECRET_KEY_1"\n  apikey: "SUPER_SECRET_KEY_2"\n',
    );
    expect(dupSecretRes.ok).toBe(false);
    if (!dupSecretRes.ok) {
      expect(dupSecretRes.reason).not.toContain("SUPER_SECRET_KEY");
    }

    // Shared section aliases clone cleanly without duplicating anchors or bleeding sonarr into radarr.
    const sharedAliasMerged = mergeBazarrConfig(
      ["arr: &arr", "  ssl: true", "sonarr: *arr", "radarr: *arr", "auth:", "  type: form", ""].join(
        "\n",
      ),
      opts,
      { syncCredentials: true },
    );
    expect(sharedAliasMerged.match(/&arr\b/g)?.length ?? 0).toBe(1);
    const parsedShared = YAML.parse(sharedAliasMerged);
    expect(parsedShared.sonarr.ip).toBe("sonarr");
    expect(parsedShared.sonarr.port).toBe(8989);
    expect(parsedShared.radarr.ip).toBe("radarr");
    expect(parsedShared.radarr.port).toBe(7878);
    expect(parsedShared.radarr.apikey).toBe(opts.radarrApiKey);

    expect(validateBazarrAuthConfig("auth:\n  type: form\n").ok).toBe(true);
    expect(validateBazarrAuthConfig("auth:\n  type: basic\n").ok).toBe(true);
    expect(validateBazarrAuthConfig("auth:\n  type: null\n").ok).toBe(true);
    for (const bad of [
      "",
      "# comment\n",
      "null\n",
      "{}\n",
      "general:\n  setup_complete: true\n",
      "auth:\n  apikey: only-key\n",
      "auth:\n  type: bogus\n",
      "auth:\n  type: ''\n",
    ]) {
      expect(validateBazarrAuthConfig(bad).ok).toBe(false);
    }
  });

  test("drops the legacy 2.7 ai-subtitle-translator sidecar block (in-process in 2.8+)", () => {
    const output = renderBazarrConfig(opts);
    expect(output).not.toContain("ai-subtitle-translator");
    expect(output).not.toContain("openrouter_encryption_key");
    expect(output).not.toContain("gemini-2.5-flash-lite-preview-09-2025");
  });

  test("marks Bazarr+ onboarding complete so first visit lands on the dashboard, not /setup", () => {
    const output = renderBazarrConfig(opts);
    expect(output).toContain("setup_complete: true");
  });

  test("sets Bazarr+ 2.8+ fresh defaults (smartfast routing, upgrade_manual/upgrade_translated false) on fresh renders without overwriting upgrades, and supports emptyEnabledProviders for DB recovery", () => {
    const fresh = renderBazarrConfig(opts);
    expect(fresh).toContain("translator:");
    expect(fresh).toContain("openrouter_provider_routing: smartfast");
    expect(fresh).toContain("upgrade_manual: false");
    expect(fresh).toContain("upgrade_translated: false");
    expect(fresh).toContain("- opensubtitles");
    expect(fresh).toContain("- addic7ed");

    // Recovery over an existing DB renders enabled_providers: [] so Bazarr+
    // startup seeding does not re-enable disabled or removed providers.
    const recovery = renderBazarrConfig({ ...opts, emptyEnabledProviders: true });
    expect(recovery).toContain("enabled_providers: []");
    expect(recovery).not.toContain("- opensubtitles");
    expect(recovery).not.toContain("- addic7ed");

    // Existing configs without translator routing or upgrade toggles (or with custom values)
    // keep their settings on merge.
    const legacyExisting = "auth:\n  apikey: existing-key\n  type: form\n";
    const mergedLegacy = mergeBazarrConfig(legacyExisting, opts);
    expect(mergedLegacy).not.toContain("openrouter_provider_routing");
    expect(mergedLegacy).not.toContain("upgrade_manual");
    expect(mergedLegacy).not.toContain("upgrade_translated");

    const customExisting = [
      "auth:",
      "  apikey: existing-key",
      "  type: form",
      "general:",
      "  upgrade_manual: true",
      "translator:",
      "  openrouter_provider_routing: throughput",
    ].join("\n");
    const mergedCustom = mergeBazarrConfig(customExisting, opts);
    expect(mergedCustom).toContain("openrouter_provider_routing: throughput");
    expect(mergedCustom).toContain("upgrade_manual: true");
    expect(mergedCustom).not.toContain("smartfast");
  });
});

describe("qbittorrent.conf", () => {
  const opts = {
    username: "admin",
    pbkdf2Hash: "@ByteArray(salt:hash)",
  };

  test("contains WebUI username", () => {
    const output = renderQbitConfig(opts);
    expect(output).toContain("WebUI\\Username=admin");
  });

  test("contains PBKDF2 password hash", () => {
    const output = renderQbitConfig(opts);
    expect(output).toContain("WebUI\\Password_PBKDF2=@ByteArray(salt:hash)");
  });

  test("WebUI port is 8080", () => {
    const output = renderQbitConfig(opts);
    expect(output).toContain("WebUI\\Port=8080");
  });

  test("default save path is /data/torrents", () => {
    const output = renderQbitConfig(opts);
    expect(output).toContain("DefaultSavePath=/data/torrents");
  });

  test("temp path is disabled", () => {
    const output = renderQbitConfig(opts);
    expect(output).toContain("TempPathEnabled=false");
  });
});

describe("recyclarr.yml", () => {
  const opts = {
    sonarrApiKey: "sonarr-api",
    radarrApiKey: "radarr-api",
  };

  test("sonarr base_url is correct", () => {
    const output = renderRecyclarrConfig(opts);
    expect(output).toContain("base_url: http://sonarr:8989");
  });

  test("radarr base_url is correct", () => {
    const output = renderRecyclarrConfig(opts);
    expect(output).toContain("base_url: http://radarr:7878");
  });

  test("sonarr api_key is set", () => {
    const output = renderRecyclarrConfig(opts);
    expect(output).toContain("api_key: sonarr-api");
  });

  test("sonarr section declares a WEB-1080p profile with cutoff", () => {
    const output = renderRecyclarrConfig(opts);
    expect(output).toContain("name: WEB-1080p");
    expect(output).toContain("until_quality: WEB 1080p");
    expect(output).toContain("type: series");
  });

  test("radarr section declares HD Bluray + WEB profile with cutoff", () => {
    const output = renderRecyclarrConfig(opts);
    expect(output).toContain("name: HD Bluray + WEB");
    expect(output).toContain("until_quality: Bluray-1080p");
    expect(output).toContain("type: movie");
  });

  test("instance names are unique across services (v8 constraint)", () => {
    const output = renderRecyclarrConfig(opts);
    // Must NOT use 'default' as instance name under both sonarr and radarr;
    // Recyclarr v8 rejects with 'Duplicate Instances: default'.
    expect(output).toContain("sonarr:\n  sonarr:");
    expect(output).toContain("radarr:\n  radarr:");
  });
});

describe("encoding.xml", () => {
  test("Intel GPU uses vaapi", () => {
    const output = renderJellyfinEncoding({ vendor: "intel" });
    expect(output).toContain("<HardwareAccelerationType>vaapi</HardwareAccelerationType>");
  });

  test("AMD GPU uses vaapi", () => {
    const output = renderJellyfinEncoding({ vendor: "amd" });
    expect(output).toContain("<HardwareAccelerationType>vaapi</HardwareAccelerationType>");
  });

  test("Nvidia GPU uses nvenc", () => {
    const output = renderJellyfinEncoding({ vendor: "nvidia" });
    expect(output).toContain("<HardwareAccelerationType>nvenc</HardwareAccelerationType>");
  });

  test("no GPU has empty HardwareAccelerationType", () => {
    const output = renderJellyfinEncoding({ vendor: "none" });
    expect(output).toContain("<HardwareAccelerationType></HardwareAccelerationType>");
  });

  test("Intel GPU includes VaapiDevice", () => {
    const output = renderJellyfinEncoding({ vendor: "intel" });
    expect(output).toContain("<VaapiDevice>/dev/dri/renderD128</VaapiDevice>");
  });

  test("Nvidia GPU has no VaapiDevice", () => {
    const output = renderJellyfinEncoding({ vendor: "nvidia" });
    expect(output).not.toContain("VaapiDevice");
  });

  test("EnableHardwareEncoding is true", () => {
    const output = renderJellyfinEncoding({ vendor: "intel" });
    expect(output).toContain("<EnableHardwareEncoding>true</EnableHardwareEncoding>");
  });
});

describe("FIRST-RUN.md", () => {
  const services = getServicesByIds(["jellyfin", "sonarr", "jellyseerr"]);

  test("lists service URLs with host IP and port", () => {
    const output = renderFirstRun({ services, hostIp: "192.168.1.10", adminUsername: "admin" });
    expect(output).toContain("192.168.1.10:8096");
    expect(output).toContain("192.168.1.10:8989");
  });

  test("admin username is mentioned", () => {
    const output = renderFirstRun({ services, hostIp: "192.168.1.10", adminUsername: "admin" });
    expect(output).toContain("admin");
  });

  test("mentions Jellyseerr manual step and 5 Bazarr+ providers (no podnapisi)", () => {
    const output = renderFirstRun({ services, hostIp: "192.168.1.10", adminUsername: "admin" });
    expect(output).toContain("Jellyseerr");
    expect(output).toContain("5 subtitle providers");
    expect(output).not.toContain("podnapisi");
  });
});

describe("dnsmasq.conf", () => {
  test("contains the address directive with tld and host IP", () => {
    const output = renderDnsmasqConf({ tld: "arr", hostIp: "192.168.1.10" });
    expect(output).toContain("address=/arr/192.168.1.10");
  });

  test("different TLD is rendered correctly", () => {
    const output = renderDnsmasqConf({ tld: "local", hostIp: "10.0.0.1" });
    expect(output).toContain("address=/local/10.0.0.1");
  });
});
