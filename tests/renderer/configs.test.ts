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

    // AST-preserving merge keeps untouched non-credential floats (1.0, 1., 0., -1.0, -1., -0.0,
    // +1.0, 0.0000001), large integers (> MAX_SAFE_INTEGER), and quoted strings
    // ('2026-12-21', '1_000', '=', "yes") intact without clobbering their types or formatting.
    const preserveInput = [
      "auth:",
      '  apikey: "existing-key"',
      "  type: form",
      '  username: "admin"',
      '  password: "pbkdf2:old:hash"',
      "general:",
      '  flask_secret_key: "keep-flask"',
      "translator:",
      "  openrouter_temperature: 1.0",
      "  t_dot: 1.",
      "  t_zero_dot: 0.",
      "  t_neg_one: -1.0",
      "  t_neg_dot: -1.",
      "  t_neg_zero: -0.0",
      "  t_plus_one: +1.0",
      "  t_tiny: 0.0000001",
      "  t_neg_tiny: -0.0000001",
      "  t_exp_neg: -1.0e+12",
      "  t_exp_pos: 1e5",
      "  big_id: 12345678901234567890",
      "opensubtitles:",
      '  username: "yes"',
      "custom:",
      "  date_str: '2026-12-21'",
      "  num_str: '1_000'",
      "  eq_str: '='",
      "",
    ].join("\n");
    const preservedMerged = mergeBazarrConfig(preserveInput, opts, { syncCredentials: true });
    // Repeated merge must preserve scientific-notation floats, signed floats, and large integers too.
    const preservedMergedTwice = mergeBazarrConfig(preservedMerged, opts, { syncCredentials: true });
    for (const candidate of [preservedMerged, preservedMergedTwice]) {
      expect(candidate).toContain("openrouter_temperature: 1.0");
      expect(candidate).toContain("t_dot: 1.0");
      expect(candidate).toContain("t_zero_dot: 0.0");
      expect(candidate).toContain("t_neg_one: -1.0");
      expect(candidate).toContain("t_neg_dot: -1.0");
      expect(candidate).toContain("t_neg_zero: -0.0");
      expect(candidate).toContain("t_plus_one: 1.0");
      expect(candidate).toContain("t_tiny: 1.0e-7");
      expect(candidate).toContain("t_neg_tiny: -1.0e-7");
      expect(candidate).toContain("t_exp_neg: -1.0e+12");
      expect(candidate).toContain("t_exp_pos: 1.0e+5");
      expect(candidate).toContain("big_id: 12345678901234567890");
      expect(candidate).toContain("date_str: '2026-12-21'");
      expect(candidate).toContain("num_str: '1_000'");
      expect(candidate).toContain("eq_str: '='");
      expect(candidate).toContain('username: "yes"');
      if (hasPyYaml) {
        const pyPreserve = spawnSync(
          "python3",
          [
            "-c",
            [
              "import sys, yaml",
              "d = yaml.safe_load(sys.stdin.read())",
              "assert type(d['translator']['openrouter_temperature']) is float and d['translator']['openrouter_temperature'] == 1.0",
              "assert type(d['translator']['t_dot']) is float and d['translator']['t_dot'] == 1.0",
              "assert type(d['translator']['t_zero_dot']) is float and d['translator']['t_zero_dot'] == 0.0",
              "assert type(d['translator']['t_neg_one']) is float and d['translator']['t_neg_one'] == -1.0",
              "assert type(d['translator']['t_neg_dot']) is float and d['translator']['t_neg_dot'] == -1.0",
              "assert type(d['translator']['t_neg_zero']) is float and d['translator']['t_neg_zero'] == 0.0",
              "assert type(d['translator']['t_plus_one']) is float and d['translator']['t_plus_one'] == 1.0",
              "assert type(d['translator']['t_tiny']) is float and d['translator']['t_tiny'] == 1e-7",
              "assert type(d['translator']['t_neg_tiny']) is float and d['translator']['t_neg_tiny'] == -1e-7",
              "assert type(d['translator']['t_exp_neg']) is float and d['translator']['t_exp_neg'] == -1.0e12",
              "assert type(d['translator']['t_exp_pos']) is float and d['translator']['t_exp_pos'] == 1.0e5",
              "assert type(d['translator']['big_id']) is int and d['translator']['big_id'] == 12345678901234567890",
              "assert type(d['opensubtitles']['username']) is str and d['opensubtitles']['username'] == 'yes'",
              "assert type(d['custom']['date_str']) is str and d['custom']['date_str'] == '2026-12-21'",
              "assert type(d['custom']['num_str']) is str and d['custom']['num_str'] == '1_000'",
              "assert type(d['custom']['eq_str']) is str and d['custom']['eq_str'] == '='",
            ].join("\n"),
          ],
          { input: candidate, encoding: "utf-8" },
        );
        expect(pyPreserve.status, pyPreserve.stderr).toBe(0);
      }
    }

    // Very large session_generation values (> MAX_SAFE_INTEGER) advance monotonically without regressing,
    // readExistingBazarrSessionGeneration returns exact bigint, and renderBazarrConfig honors authType + bigint.
    const hugeGenMerged = mergeBazarrConfig(
      "auth:\n  type: form\n  username: admin\n  password: pbkdf2:old:hash\n  session_generation: 12345678901234567890\n",
      opts,
      { syncCredentials: true },
    );
    expect(hugeGenMerged).toContain("session_generation: 12345678901234567891");
    expect(readExistingBazarrSessionGeneration(hugeGenMerged)).toBe(12345678901234567891n);

    const basicFresh = renderBazarrConfig({
      ...opts,
      authType: "basic",
      sessionGeneration: 9007199254740992n,
    });
    expect(basicFresh).toContain("type: basic");
    expect(basicFresh).toContain('username: "admin"');
    expect(basicFresh).toContain("session_generation: 9007199254740992");
    expect(readExistingBazarrSessionGeneration(basicFresh)).toBe(9007199254740992n);

    const nullFresh = renderBazarrConfig({ ...opts, authType: null, sessionGeneration: 5n });
    expect(nullFresh).toContain("type: null");
    expect(nullFresh).not.toContain('username: "admin"');
    expect(nullFresh).toContain("session_generation: 5");

    // Dynaconf/YAML 1.1 plain integer forms (`1_000`, `0b1101`, `0o77`, `0x1_0`, `0755`)
    // parse without regressing session_generation, while quoted strings are ignored.
    expect(readExistingBazarrSessionGeneration("auth:\n  session_generation: 1_000\n")).toBe(1000n);
    expect(readExistingBazarrSessionGeneration("auth:\n  session_generation: 0b1101\n")).toBe(13n);
    expect(readExistingBazarrSessionGeneration("auth:\n  session_generation: 0o77\n")).toBe(63n);
    expect(readExistingBazarrSessionGeneration("auth:\n  session_generation: 0x1_0\n")).toBe(16n);
    expect(readExistingBazarrSessionGeneration("auth:\n  session_generation: 0o755\n")).toBe(493n);
    expect(readExistingBazarrSessionGeneration("auth:\n  session_generation: 0755\n")).toBe(755n);
    expect(readExistingBazarrSessionGeneration('auth:\n  session_generation: "1_000"\n')).toBeUndefined();
    expect(readExistingBazarrSessionGeneration("auth:\n  session_generation: 0X10\n")).toBeUndefined();
    expect(readExistingBazarrSessionGeneration("auth:\n  session_generation: 0B11\n")).toBeUndefined();
    expect(readExistingBazarrSessionGeneration("auth:\n  session_generation: !!str 5\n")).toBeUndefined();
    // Integral-valued YAML floats (`1.0`, `1e3`, `0.0`, `1e30`) are rejected just as Bazarr+ rejects floats.
    expect(readExistingBazarrSessionGeneration("auth:\n  session_generation: 1.0\n")).toBeUndefined();
    expect(readExistingBazarrSessionGeneration("auth:\n  session_generation: 1e3\n")).toBeUndefined();
    expect(readExistingBazarrSessionGeneration("auth:\n  session_generation: 0.0\n")).toBeUndefined();
    expect(readExistingBazarrSessionGeneration("auth:\n  session_generation: 1e30\n")).toBeUndefined();

    // Advancing a previously malformed float, EXP, quoted, or !!str-tagged session_generation
    // replaces the scalar with a fresh plain integer (preserving anchors/comments) so Bazarr+
    // never resets it to 0 and aliases do not crash.
    for (const malformedGen of ["1.0", "1.5", "1e3", '"1.0"', "!!str 123", "0.0"]) {
      const fixedGenYaml = mergeBazarrConfig(
        `auth:\n  type: form\n  username: admin\n  password: pbkdf2:old:hash\n  session_generation: ${malformedGen}\n`,
        { ...opts, sessionGeneration: 2000n },
        { syncCredentials: true },
      );
      expect(fixedGenYaml).toMatch(/^\s+session_generation: 2000$/m);
      expect(readExistingBazarrSessionGeneration(fixedGenYaml)).toBe(2000n);
      if (hasPyYaml) {
        const pyGen = spawnSync(
          "python3",
          [
            "-c",
            "import sys, yaml; d = yaml.safe_load(sys.stdin.read()); assert type(d['auth']['session_generation']) is int and d['auth']['session_generation'] == 2000",
          ],
          { input: fixedGenYaml, encoding: "utf-8" },
        );
        expect(pyGen.status, pyGen.stderr).toBe(0);
      }
    }

    // YAML anchors on auth.session_generation rescue external aliases with their pre-edit value
    // before advancing session_generation (so sibling service ports and custom refs stay intact).
    const anchoredYaml = mergeBazarrConfig(
      "auth:\n  type: form\n  username: admin\n  password: pbkdf2:old:hash\n  session_generation: &gen_anchor 9999\nsonarr:\n  port: *gen_anchor\ncustom:\n  ref: *gen_anchor\n",
      opts,
      { syncCredentials: true },
    );
    expect(validateBazarrAuthConfig(anchoredYaml).ok).toBe(true);
    const parsedAnchoredGen = YAML.parse(anchoredYaml, { merge: true });
    expect(parsedAnchoredGen.auth.session_generation).toBe(10000);
    expect(parsedAnchoredGen.sonarr.port).toBe(9999);
    expect(parsedAnchoredGen.custom.ref).toBe(9999);
    expect(readExistingBazarrSessionGeneration(anchoredYaml)).toBe(10000n);

    // Invalid tagged Sonarr/Radarr/auth string fields (`!!binary YWJj`) are replaced
    // cleanly rather than preserved as bytes.
    const binaryServiceFieldsYaml = mergeBazarrConfig(
      "auth:\n  type: form\n  apikey: keep-key\n  username: !!binary YWJj\n  password: !!binary YWJj\nsonarr:\n  ip: !!binary YWJj\n  apikey: !!binary YWJj\nradarr:\n  ip: !!binary YWJj\n  apikey: !!binary YWJj\n",
      opts,
      { syncCredentials: false },
    );
    expect(validateBazarrAuthConfig(binaryServiceFieldsYaml).ok).toBe(true);
    expect(binaryServiceFieldsYaml).not.toContain("!!binary");
    const parsedBinaryServiceFields = YAML.parse(binaryServiceFieldsYaml, { merge: true });
    expect(parsedBinaryServiceFields.auth.username).toBe(opts.username);
    expect(parsedBinaryServiceFields.auth.password).toBe(opts.passwordHash);
    expect(parsedBinaryServiceFields.sonarr.ip).toBe("sonarr");
    expect(parsedBinaryServiceFields.sonarr.apikey).toBe(opts.sonarrApiKey);
    expect(parsedBinaryServiceFields.radarr.ip).toBe("radarr");
    expect(parsedBinaryServiceFields.radarr.apikey).toBe(opts.radarrApiKey);

    // Recursive alias materialization during merge expansion preserves inline alias comments.
    const recursiveAliasCommentYaml = mergeBazarrConfig(
      "auth:\n  type: form\n  apikey: abc\n  <<:\n    seed: &u old\n    note: *u # keep me\n",
      opts,
      { syncCredentials: true },
    );
    expect(validateBazarrAuthConfig(recursiveAliasCommentYaml).ok).toBe(true);
    expect(recursiveAliasCommentYaml).toContain("note: old # keep me");

    // Explicitly tagged quoted integers (`!!int "9_999"`) are recognized for both
    // auth.session_generation monotonicity and custom Sonarr/Radarr ports.
    const taggedQuotedIntYaml =
      'auth:\n  type: form\n  username: admin\n  password: pbkdf2:old:hash\n  session_generation: &g !!int "9_999"\nsonarr:\n  port: *g\ncustom:\n  ref: *g\n';
    expect(readExistingBazarrSessionGeneration(taggedQuotedIntYaml)).toBe(9999n);
    const mergedTaggedInt = mergeBazarrConfig(taggedQuotedIntYaml, opts, { syncCredentials: true });
    expect(validateBazarrAuthConfig(mergedTaggedInt).ok).toBe(true);
    expect(readExistingBazarrSessionGeneration(mergedTaggedInt)).toBe(10000n);
    expect(mergedTaggedInt).toMatch(/^\s+port: !!int 9_999$/m);
    expect(mergedTaggedInt).toMatch(/^\s+ref: !!int 9_999$/m);

    // Signed underscore plain integers (`+_9999`) and whitespace-bearing explicit `!!int`
    // (`!!int " 9999 "`, `!!int |\n  9999`) + `!!float " 1.5 "` pass validation, preserve
    // generation monotonicity and custom service ports, and re-validate cleanly.
    const signedUnderIntYaml =
      "auth:\n  type: form\n  username: old\n  password: old\n  session_generation: +_9999\nsonarr:\n  port: +_9999\n";
    expect(validateBazarrAuthConfig(signedUnderIntYaml).ok).toBe(true);
    expect(readExistingBazarrSessionGeneration(signedUnderIntYaml)).toBe(9999n);
    const mergedSignedUnder = mergeBazarrConfig(signedUnderIntYaml, opts, { syncCredentials: true });
    expect(validateBazarrAuthConfig(mergedSignedUnder).ok).toBe(true);
    expect(readExistingBazarrSessionGeneration(mergedSignedUnder)).toBe(10000n);
    expect(mergedSignedUnder).toMatch(/^\s+port: \+_9999$/m);

    for (const wsIntYaml of [
      'auth:\n  type: form\n  apikey: abc\n  session_generation: !!int " 9999 "\nprovider:\n  v: !!int " 9999 "\n  f: !!float " 1.5 "\n',
      "auth:\n  type: form\n  apikey: abc\n  session_generation: !!int |\n    9999\nprovider:\n  v: !!int |\n    9999\n  f: !!float |\n    1.5\n",
      'auth:\n  type: form\n  apikey: abc\n  session_generation: !!int "９９９９"\nprovider:\n  v: !!int "0x0x10"\n  v2: !!int "0x０x10"\n  v3: !!int "0b０b11"\n  v4: !!int "0o０o11"\n  f: !!float "１.５"\n',
    ]) {
      expect(validateBazarrAuthConfig(wsIntYaml).ok).toBe(true);
      expect(readExistingBazarrSessionGeneration(wsIntYaml)).toBe(9999n);
      const mergedWsInt = mergeBazarrConfig(wsIntYaml, opts, { syncCredentials: true });
      expect(validateBazarrAuthConfig(mergedWsInt).ok).toBe(true);
      expect(readExistingBazarrSessionGeneration(mergedWsInt)).toBe(10000n);
    }

    // BOM-prefixed tagged numbers (`!!int "\uFEFF9999"`, `!!float "\uFEFF1.5"`), decimal integers
    // over Python's 4300-digit limit, non-canonical managed nested keys (`SESSION_GENERATION`,
    // `Port`, aliased/inherited variants), whole-section directives (`sonarr: '@json ...'`), and
    // Dynaconf directives on managed fields fail validation and merge upfront.
    const nines4300 = "9".repeat(4300);
    const nines4301 = "9".repeat(4301);
    for (const rejectedNumericOrDirective of [
      'auth:\n  type: form\n  apikey: abc\nsonarr:\n  port: !!int "\\uFEFF9999"\n',
      'auth:\n  type: form\n  apikey: abc\nprovider:\n  f: !!float "\\uFEFF1.5"\n',
      `auth:\n  type: form\n  apikey: abc\nprovider:\n  n: ${nines4301}\n`,
      `auth:\n  type: form\n  apikey: abc\nprovider:\n  n: !!int "${nines4301}"\n`,
      'auth:\n  type: form\n  apikey: abc\n  session_generation: "@int 9999"\n',
      'auth:\n  type: form\n  apikey: abc\nsonarr:\n  port: "@int 9999"\n',
      'auth:\n  type: form\n  apikey: abc\nsonarr:\n  ip: "@str custom"\n  apikey: "@str abc"\n',
      'auth:\n  type: form\n  apikey: abc\nradarr:\n  ip: "@int 1"\n',
      'auth:\n  type: "@str basic"\n  apikey: abc\n',
      'auth:\n  type: form\n  apikey: abc\nsonarr: \'@json {"port":9999,"ip":"custom"}\'\n',
      "auth:\n  type: form\n  apikey: abc\n  SESSION_GENERATION: 9999\n",
      "auth:\n  type: form\n  apikey: abc\n  session generation: 9999\n",
      "auth:\n  type: form\n  apikey: abc\n  session-generation: 9999\n",
      "auth:\n  type: form\n  apikey: abc\n  <<: {SESSION_GENERATION: 9999}\n",
      "auth:\n  type: form\n  apikey: abc\n  <<: {session generation: 9999}\n",
      "k: &k SESSION_GENERATION\nauth:\n  type: form\n  apikey: abc\n  *k : 9999\n",
      "k: &k session generation\nauth:\n  type: form\n  apikey: abc\n  *k : 9999\n",
      "auth:\n  type: form\n  apikey: abc\n  [session, generation]: 9999\n",
      "auth:\n  type: form\n  apikey: abc\ngeneral:\n  use sonarr: false\n",
      "auth:\n  type: form\n  apikey: abc\ngeneral:\n  flask-secret-key: abc\n",
      "auth:\n  type: form\n  apikey: abc\nsonarr:\n  Port: 9999\n",
      'auth:\n  type: form\n  apikey: abc\n"auth--": {type: null}\n',
    ]) {
      expect(validateBazarrAuthConfig(rejectedNumericOrDirective).ok).toBe(false);
      expect(() =>
        mergeBazarrConfig(rejectedNumericOrDirective, opts, { syncCredentials: true }),
      ).toThrow();
    }
    // Non-colliding Box._safe_attr keys (`--auth--` -> `auth_`, `--session-generation--` ->
    // `session_generation_`) are NOT falsely rejected, and explicitly higher opts.sessionGeneration
    // advances session_generation even when login credentials are unchanged.
    const nonCollidingSafeAttrYaml =
      'auth:\n  type: form\n  username: "admin"\n  password: "' +
      opts.passwordHash +
      '"\n  apikey: abc\n  session_generation: 20\n  "--session-generation--": 9999\n"--auth--": {type: null}\n';
    expect(validateBazarrAuthConfig(nonCollidingSafeAttrYaml).ok).toBe(true);
    const mergedHigherRequestedGen = mergeBazarrConfig(
      nonCollidingSafeAttrYaml,
      { ...opts, sessionGeneration: 1800000000n },
      { syncCredentials: true },
    );
    expect(validateBazarrAuthConfig(mergedHigherRequestedGen).ok).toBe(true);
    expect(readExistingBazarrSessionGeneration(mergedHigherRequestedGen)).toBe(1800000000n);
    // Incrementing a 4300-digit all-nines session_generation would overflow Python's 4300-digit
    // decimal limit (4301 digits) and is refused cleanly before writing an unloadable file.
    const maxDigitsGenYaml = `auth:\n  type: form\n  username: old\n  password: old\n  apikey: abc\n  session_generation: ${nines4300}\n`;
    expect(validateBazarrAuthConfig(maxDigitsGenYaml).ok).toBe(true);
    expect(() =>
      mergeBazarrConfig(maxDigitsGenYaml, opts, { syncCredentials: true }),
    ).toThrow(/4300-digit/);

    // Numeric-looking and date-looking replacement usernames (`"1234"`, `"2024-01-01"`) are
    // quoted before loginChanged evaluation so generation increments on repair and stays stable
    // when unchanged.
    for (const trickyUser of ["1234", "2024-01-01"]) {
      const repairedUserYaml = mergeBazarrConfig(
        `auth:\n  type: form\n  username: !!binary YWJj\n  password: "${opts.passwordHash}"\n  session_generation: 20\n`,
        { ...opts, username: trickyUser },
        { syncCredentials: true },
      );
      expect(readExistingBazarrSessionGeneration(repairedUserYaml)).toBe(21n);
      const unchangedUserYaml = mergeBazarrConfig(
        `auth:\n  type: form\n  username: "${trickyUser}"\n  password: "${opts.passwordHash}"\n  session_generation: 20\n`,
        { ...opts, username: trickyUser },
        { syncCredentials: true },
      );
      expect(readExistingBazarrSessionGeneration(unchangedUserYaml)).toBe(20n);
    }

    // Directly replaced alias values preserve inline comments (`username: *u # keep me`).
    const directAliasCommentYaml = mergeBazarrConfig(
      "custom:\n  name: &u admin\nauth:\n  type: form\n  username: *u # keep me\n  password: old\n",
      opts,
      { syncCredentials: true },
    );
    expect(validateBazarrAuthConfig(directAliasCommentYaml).ok).toBe(true);
    expect(directAliasCommentYaml).toContain(`username: "${opts.username}" # keep me`);

    for (const taggedBadType of ["!!bool false", "!!int 1"]) {
      const fixedAuthYaml = mergeBazarrConfig(
        `auth:\n  type: ${taggedBadType}\n  apikey: keep-key\n`,
        opts,
        { syncCredentials: true },
      );
      expect(validateBazarrAuthConfig(fixedAuthYaml).ok).toBe(true);
      expect(fixedAuthYaml).toMatch(/^\s+type: form$/m);
    }

    // Explicit non-string YAML tags on synchronized credential / secret fields (`!!int`, `!!bool`,
    // `!!null`) are replaced cleanly without leaking invalid tags or `.nan`.
    const taggedCredsYaml = mergeBazarrConfig(
      [
        "auth:",
        "  type: form",
        "  apikey: !!bool true",
        "  username: !!int 1",
        "  password: !!bool false",
        "general:",
        '  flask_secret_key: !!null ""',
        "",
      ].join("\n"),
      opts,
      { forceApiKey: true, syncCredentials: true },
    );
    expect(taggedCredsYaml).not.toContain("!!int");
    expect(taggedCredsYaml).not.toContain("!!bool");
    expect(taggedCredsYaml).not.toContain("!!null");
    expect(taggedCredsYaml).not.toContain(".nan");
    expect(
      bazarrConfigMatchesPasswordHash(taggedCredsYaml, opts.passwordHash, "form", opts.username),
    ).toBe(true);
    expect(readExistingBazarrFlaskSecret(taggedCredsYaml)).toBe(opts.flaskSecretKey);

    // YAML aliases on auth.type (`*mode`, `*null_mode`) and auth.session_generation (`*generation`)
    // resolve to their anchored targets so auth mode is preserved and generation advances monotonically.
    const aliasedGenYaml = [
      "general:",
      "  port: &generation 6767",
      "mode: &mode basic",
      "auth:",
      "  type: *mode",
      "  apikey: keep-alias-key",
      "  session_generation: *generation",
      "",
    ].join("\n");
    expect(readExistingBazarrSessionGeneration(aliasedGenYaml)).toBe(6767n);
    const mergedAliased = mergeBazarrConfig(aliasedGenYaml, opts, { syncCredentials: true });
    expect(mergedAliased).toContain("type: *mode");
    expect(mergedAliased).toContain("session_generation: 6768");
    expect(
      bazarrConfigMatchesPasswordHash(mergedAliased, opts.passwordHash, "basic", opts.username),
    ).toBe(true);

    const aliasedNullYaml = "n: &n null\nauth:\n  type: *n\n  apikey: keep-null-alias\n";
    const mergedAliasedNull = mergeBazarrConfig(aliasedNullYaml, opts, { syncCredentials: true });
    expect(mergedAliasedNull).toContain("type: *n");
    expect(mergedAliasedNull).not.toContain('username: "admin"');

    // Whole-section YAML aliases (`auth: *a`, `general: *g`) and `<<:` merge keys preserve
    // all existing keys (cookie_secure, secrets_encryption_key, enabled_providers, auth.type,
    // session_generation) without mutating the anchor source or rolling back session_generation.
    const sectionAliasYaml = [
      "defaults: &a",
      "  type: basic",
      "  apikey: section-alias-key",
      "  session_generation: 700",
      "  cookie_secure: always",
      "gen_defaults: &g",
      '  secrets_encryption_key: "keep-master-key"',
      "  enabled_providers:",
      "    - opensubtitles",
      "auth: *a",
      "general: *g",
      "",
    ].join("\n");
    expect(readExistingBazarrSessionGeneration(sectionAliasYaml)).toBe(700n);
    const mergedSectionAlias = mergeBazarrConfig(sectionAliasYaml, opts, { syncCredentials: true });
    expect(mergedSectionAlias).toContain("cookie_secure: always");
    expect(mergedSectionAlias).toContain('secrets_encryption_key: "keep-master-key"');
    expect(mergedSectionAlias).toContain("- opensubtitles");
    expect(mergedSectionAlias).toContain("session_generation: 701");
    expect(
      bazarrConfigMatchesPasswordHash(mergedSectionAlias, opts.passwordHash, "basic", opts.username),
    ).toBe(true);
    // Anchor source sections remain completely untouched (not mutated by edits to auth/general).
    const parsedSectionAlias = YAML.parse(mergedSectionAlias);
    expect(parsedSectionAlias.defaults.session_generation).toBe(700);
    expect(parsedSectionAlias.defaults.type).toBe("basic");
    expect(parsedSectionAlias.gen_defaults.secrets_encryption_key).toBe("keep-master-key");

    const mergeKeyYaml = [
      "base: &b",
      "  type: basic",
      "  apikey: merge-key-api",
      "  session_generation: 500",
      "auth:",
      "  <<: *b",
      "",
    ].join("\n");
    expect(readExistingBazarrSessionGeneration(mergeKeyYaml)).toBe(500n);
    const mergedMergeKey = mergeBazarrConfig(mergeKeyYaml, opts, { syncCredentials: true });
    expect(mergedMergeKey).toContain("session_generation: 501");
    expect(readExistingBazarrApiKey(mergedMergeKey)).toBe("merge-key-api");
    expect(
      bazarrConfigMatchesPasswordHash(mergedMergeKey, opts.passwordHash, "basic", opts.username),
    ).toBe(true);

    // Root-level `<<:` merge keys preserve inherited auth/general sections and session_generation.
    const rootMergeYaml = [
      "<<:",
      "  auth:",
      "    type: form",
      "    apikey: root-merge-key",
      "    session_generation: 57",
      "    cookie_secure: always",
      "  general:",
      "    enabled_providers:",
      "      - foo",
      "    secrets_encryption_key: master",
      "",
    ].join("\n");
    expect(readExistingBazarrSessionGeneration(rootMergeYaml)).toBe(57n);
    const mergedRootMerge = mergeBazarrConfig(rootMergeYaml, { ...opts, sessionGeneration: 1n }, {
      syncCredentials: true,
    });
    const parsedRootMerge = YAML.parse(mergedRootMerge);
    expect(parsedRootMerge.auth.session_generation).toBe(58);
    expect(parsedRootMerge.auth.cookie_secure).toBe("always");
    expect(parsedRootMerge.general.enabled_providers).toEqual(["foo"]);
    expect(parsedRootMerge.general.secrets_encryption_key).toBe("master");

    // Inline anchors inside expanded `<<:` pairs (`<<: &arr` and `<<: { type: &t form }`)
    // are rescued before removing the merge pair so sibling and untouched sections stay intact.
    const inlineAnchorMergeYaml = [
      "auth:",
      "  type: form",
      "  apikey: inline-key",
      "sonarr:",
      "  <<: &arr",
      "    ip: remote",
      "    ssl: true",
      "radarr:",
      "  <<: *arr",
      "untouched:",
      "  ref: *arr",
      "",
    ].join("\n");
    const mergedInlineAnchor = mergeBazarrConfig(inlineAnchorMergeYaml, opts, {
      syncCredentials: true,
    });
    const parsedInlineAnchor = YAML.parse(mergedInlineAnchor, { merge: true });
    expect(parsedInlineAnchor.sonarr.ip).toBe("remote");
    expect(parsedInlineAnchor.sonarr.ssl).toBe(true);
    expect(parsedInlineAnchor.radarr.ip).toBe("remote");
    expect(parsedInlineAnchor.radarr.ssl).toBe(true);
    expect(parsedInlineAnchor.untouched.ref).toEqual({ ip: "remote", ssl: true });

    const nestedInlineAnchorYaml = [
      "auth:",
      "  <<:",
      "    type: &t form",
      "    apikey: nested-key",
      "general:",
      "  x: *t",
      "",
    ].join("\n");
    const mergedNestedInline = mergeBazarrConfig(nestedInlineAnchorYaml, opts, {
      syncCredentials: true,
    });
    expect(YAML.parse(mergedNestedInline).general.x).toBe("form");

    // Intra-pair aliases inside a removed root/section merge pair, anchored sections merged by
    // sibling sections (`sonarr: &arr` -> `radarr: { <<: *arr }`), and reused anchor names
    // (`other: &arr` / `other2: *arr`) all resolve by exact node identity without data loss.
    const intraRootMergeYaml = [
      "<<:",
      "  sonarr: &arr {ip: remote, port: 9999, ssl: true}",
      "  radarr: {<<: *arr, port: 8888}",
      "auth: {type: form, apikey: intra-key}",
      "",
    ].join("\n");
    const parsedIntraRoot = YAML.parse(
      mergeBazarrConfig(intraRootMergeYaml, opts, { syncCredentials: true }),
      { merge: true },
    );
    expect(parsedIntraRoot.sonarr.ip).toBe("remote");
    expect(parsedIntraRoot.sonarr.port).toBe(9999);
    expect(parsedIntraRoot.sonarr.ssl).toBe(true);
    expect(parsedIntraRoot.radarr.ip).toBe("remote");
    expect(parsedIntraRoot.radarr.port).toBe(8888);
    expect(parsedIntraRoot.radarr.ssl).toBe(true);
    expect(parsedIntraRoot.radarr.apikey).toBe(opts.radarrApiKey);

    const intraScalarAliasYaml =
      "auth: {<<: {type: form, apikey: intra-k, username: &u old, other: *u}}\n";
    expect(
      YAML.parse(mergeBazarrConfig(intraScalarAliasYaml, opts, { syncCredentials: true })).auth
        .other,
    ).toBe("old");

    const seqIntraMergeYaml =
      "auth: {type: form, apikey: seq-k}\nsonarr: {<<: [&b {ip: remote}, {port: 8989, extra: *b}]}\n";
    expect(
      YAML.parse(mergeBazarrConfig(seqIntraMergeYaml, opts, { syncCredentials: true })).sonarr
        .extra,
    ).toEqual({ ip: "remote" });

    const anchoredSectionSiblingYaml = [
      "auth: {type: form, apikey: sib-k}",
      "sonarr: &arr {base_url: /, ssl: false}",
      "radarr: {<<: *arr}",
      "",
    ].join("\n");
    const parsedAnchoredSibling = YAML.parse(
      mergeBazarrConfig(anchoredSectionSiblingYaml, opts, { syncCredentials: true }),
      { merge: true },
    );
    expect(parsedAnchoredSibling.sonarr.apikey).toBe(opts.sonarrApiKey);
    expect(parsedAnchoredSibling.sonarr.ip).toBe("sonarr");
    expect(parsedAnchoredSibling.sonarr.port).toBe(8989);
    expect(parsedAnchoredSibling.radarr.apikey).toBe(opts.radarrApiKey);
    expect(parsedAnchoredSibling.radarr.ip).toBe("radarr");
    expect(parsedAnchoredSibling.radarr.port).toBe(7878);
    expect(parsedAnchoredSibling.radarr.base_url).toBe("/");
    expect(parsedAnchoredSibling.radarr.ssl).toBe(false);

    const reusedAnchorNameYaml = [
      "auth: {type: form, apikey: reuse-k}",
      "sonarr: {<<: &arr {ip: remote}}",
      "other: &arr {ip: OTHER}",
      "other2: *arr",
      "",
    ].join("\n");
    const parsedReusedAnchor = YAML.parse(
      mergeBazarrConfig(reusedAnchorNameYaml, opts, { syncCredentials: true }),
      { merge: true },
    );
    expect(parsedReusedAnchor.sonarr.ip).toBe("remote");
    expect(parsedReusedAnchor.other2).toEqual({ ip: "OTHER" });

    // Reused anchor name AFTER a root/section merge pair (`<<: { sonarr: &arr ..., radarr: { <<: *arr } }`
    // followed by `other: &arr { ip: OTHER }` and `other2: *arr`) keeps each alias bound to its
    // original preceding anchor because cloned pairs are spliced in-place at the merge pair's index.
    const splicedScopeRootYaml = [
      "auth: {type: form, apikey: scope-k}",
      "<<: {sonarr: &arr {ip: remote}, radarr: {<<: *arr}}",
      "other: &arr {ip: OTHER}",
      "other2: *arr",
      "",
    ].join("\n");
    const parsedSplicedScopeRoot = YAML.parse(
      mergeBazarrConfig(splicedScopeRootYaml, opts, { syncCredentials: true }),
      { merge: true },
    );
    expect(parsedSplicedScopeRoot.sonarr.ip).toBe("remote");
    expect(parsedSplicedScopeRoot.radarr.ip).toBe("remote");
    expect(parsedSplicedScopeRoot.other2).toEqual({ ip: "OTHER" });

    const splicedScopeSecYaml = [
      "auth: {type: form, apikey: scope-sec-k}",
      "sonarr: {<<: {ip: &h S, base_url: *h}, extra: &h X}",
      "",
    ].join("\n");
    const parsedSplicedScopeSec = YAML.parse(
      mergeBazarrConfig(splicedScopeSecYaml, opts, { syncCredentials: true }),
      { merge: true },
    );
    expect(parsedSplicedScopeSec.sonarr.ip).toBe("S");
    expect(parsedSplicedScopeSec.sonarr.base_url).toBe("S");
    expect(parsedSplicedScopeSec.sonarr.extra).toBe("X");

    // Reused anchor names between source and merge consumer, inside a merge value,
    // or between an aliased section source and consumer keep every inner alias bound
    // to its original source-position anchor without creating alias cycles.
    const redefinedBetweenMergeYaml = [
      "first: &k original",
      "defaults: &d { apikey: *k }",
      "other: &k replacement",
      "auth: { <<: *d, type: form }",
      "",
    ].join("\n");
    const parsedRedefinedBetweenMerge = YAML.parse(
      mergeBazarrConfig(redefinedBetweenMergeYaml, opts, { syncCredentials: true }),
      { merge: true },
    );
    expect(parsedRedefinedBetweenMerge.auth.apikey).toBe("original");
    expect(parsedRedefinedBetweenMerge.other).toBe("replacement");

    const redefinedInsideSectionMergeYaml = [
      "auth: {type: form, apikey: inside-sec-k}",
      "sonarr: {<<: {base_url: &p /sonarr, ip: *p, extra: &p other}}",
      "",
    ].join("\n");
    const parsedRedefinedInsideSec = YAML.parse(
      mergeBazarrConfig(redefinedInsideSectionMergeYaml, opts, { syncCredentials: true }),
      { merge: true },
    );
    expect(parsedRedefinedInsideSec.sonarr.ip).toBe("/sonarr");
    expect(parsedRedefinedInsideSec.sonarr.extra).toBe("other");

    const redefinedInsideRootMergeYaml = [
      "auth: {type: form, apikey: inside-root-k}",
      "<<: {sonarr: {ip: &h remote, apikey: sk}, radarr: {ip: *h, apikey: rk}, x: &h later}",
      "",
    ].join("\n");
    const parsedRedefinedInsideRoot = YAML.parse(
      mergeBazarrConfig(redefinedInsideRootMergeYaml, opts, { syncCredentials: true }),
      { merge: true },
    );
    expect(parsedRedefinedInsideRoot.sonarr.ip).toBe("remote");
    expect(parsedRedefinedInsideRoot.radarr.ip).toBe("remote");
    expect(parsedRedefinedInsideRoot.x).toBe("later");

    const redefinedAliasedSectionYaml = [
      "auth: {type: form, apikey: alias-sec-k}",
      "h0: &h ONE",
      "base: &b {ip: *h}",
      "z: &h TWO",
      "sonarr: *b",
      "",
    ].join("\n");
    const parsedRedefinedAliasedSec = YAML.parse(
      mergeBazarrConfig(redefinedAliasedSectionYaml, opts, { syncCredentials: true }),
      { merge: true },
    );
    expect(parsedRedefinedAliasedSec.sonarr.ip).toBe("ONE");
    expect(parsedRedefinedAliasedSec.z).toBe("TWO");

    // Anchored scalar values (`sonarr: { ip: &host "", apikey: &key "" }` aliased by `radarr`)
    // rescue dependent aliases before replacing so Sonarr values never leak into Radarr.
    const anchoredScalarSiblingYaml = [
      "auth: {type: form, apikey: scalar-sib-k}",
      'sonarr: {ip: &host "", apikey: &key ""}',
      "radarr: {ip: *host, apikey: *key}",
      "",
    ].join("\n");
    const parsedAnchoredScalarSibling = YAML.parse(
      mergeBazarrConfig(anchoredScalarSiblingYaml, opts, { syncCredentials: true }),
      { merge: true },
    );
    expect(parsedAnchoredScalarSibling.sonarr.ip).toBe("sonarr");
    expect(parsedAnchoredScalarSibling.sonarr.apikey).toBe(opts.sonarrApiKey);
    expect(parsedAnchoredScalarSibling.radarr.ip).toBe("radarr");
    expect(parsedAnchoredScalarSibling.radarr.apikey).toBe(opts.radarrApiKey);

    // HTTP-header safety check catches padded, control-char, and non-ASCII/non-Latin-1 API keys.
    expect(isHttpHeaderSafeBazarrApiKey("valid-key-123")).toBe(true);
    expect(isHttpHeaderSafeBazarrApiKey("  padded  ")).toBe(false);
    expect(isHttpHeaderSafeBazarrApiKey("bad\nkey")).toBe(false);
    expect(isHttpHeaderSafeBazarrApiKey("a\u0001b")).toBe(false);
    expect(isHttpHeaderSafeBazarrApiKey("a東b")).toBe(false);
    expect(isHttpHeaderSafeBazarrApiKey("ключ")).toBe(false);
    expect(isHttpHeaderSafeBazarrApiKey("abc\u00a0")).toBe(false);

    // validateExistingBazarrApiKeyForHttp distinguishes absent/null/undecryptable enc:v1: keys
    // from whitespace-only, Dynaconf non-string (0b1101, 1_000, !!int 1_000, 2026-01-01, =),
    // non-v1 / whitespace-padded enc:v1: plaintext keys, padded, control, or non-ASCII keys.
    expect(validateExistingBazarrApiKeyForHttp("auth:\n  type: form\n").ok).toBe(true);
    expect(validateExistingBazarrApiKeyForHttp("auth:\n  type: form\n  apikey: null\n").ok).toBe(true);
    expect(validateExistingBazarrApiKeyForHttp("auth:\n  type: form\n  apikey: valid-key-123\n").ok).toBe(true);
    expect(validateExistingBazarrApiKeyForHttp('auth:\n  type: form\n  apikey: "1_000"\n').ok).toBe(true);
    expect(validateExistingBazarrApiKeyForHttp("auth:\n  type: form\n  apikey: !!str 1_000\n").ok).toBe(true);
    expect(validateExistingBazarrApiKeyForHttp("auth:\n  type: form\n  apikey: _1\n").ok).toBe(true);
    expect(validateExistingBazarrApiKeyForHttp("auth:\n  type: form\n  apikey: .5e2\n").ok).toBe(true);
    expect(validateExistingBazarrApiKeyForHttp('auth:\n  type: form\n  apikey: "<<"\n').ok).toBe(true);
    expect(validateExistingBazarrApiKeyForHttp('auth:\n  type: form\n  apikey: "@upper"\n').ok).toBe(true);
    expect(validateExistingBazarrApiKeyForHttp("auth:\n  type: form\n  apikey: enc:v1:undecryptable\n").ok).toBe(true);
    for (const badYaml of [
      'auth:\n  type: form\n  apikey: ""\n',
      'auth:\n  type: form\n  apikey: "   "\n',
      'auth:\n  type: form\n  apikey: "\u00a0"\n',
      'auth:\n  type: form\n  apikey: "  padded  "\n',
      'auth:\n  type: form\n  apikey: " enc:v1:abc"\n',
      'auth:\n  type: form\n  apikey: "enc:v2:bad "\n',
      'auth:\n  type: form\n  apikey: "@int"\n',
      'auth:\n  type: form\n  apikey: "@integer"\n',
      'auth:\n  type: form\n  apikey: "@stranger"\n',
      'auth:\n  type: form\n  apikey: "@nullify"\n',
      'auth:\n  type: form\n  apikey: "@str foo"\n',
      'auth:\n  type: form\n  apikey: "a東b"\n',
      "auth:\n  type: form\n  apikey: 0b1101\n",
      "auth:\n  type: form\n  apikey: 1_000\n",
      "auth:\n  type: form\n  apikey: !!int 1_000\n",
      "auth:\n  type: form\n  apikey: 2026-01-01\n",
      "auth:\n  type: form\n  apikey: 1_000.5\n",
      "auth:\n  type: form\n  apikey: =\n",
      "auth:\n  type: form\n  apikey: <<\n",
      "auth:\n  type: form\n  apikey: !!int 123\n",
      "auth:\n  type: form\n  apikey: !!bool true\n",
      "d: &d { apikey: 0b1101 }\nauth:\n  <<: *d\n  type: form\n",
    ]) {
      expect(validateExistingBazarrApiKeyForHttp(badYaml).ok).toBe(false);
    }
    // Padded or non-v1 enc:v* plaintext keys are NOT treated as encrypted ciphertext.
    expect(readExistingBazarrApiKey('auth:\n  type: form\n  apikey: " enc:v1:abc"\n')).toBe(" enc:v1:abc");
    expect(readExistingBazarrApiKey('auth:\n  type: form\n  apikey: "enc:v2:bad "\n')).toBe("enc:v2:bad ");

    // Dynaconf 3.2.13 plain strings like `.5e2` are preserved verbatim in auth.apikey
    // and untouched provider credentials instead of being converted to floats (`5.0e+1`),
    // while unquoted `<<` is repaired during merge.
    const dotExpYaml = "auth: {type: form, apikey: .5e2}\nprovider: {password: .5e2}\n";
    expect(readExistingBazarrApiKey(dotExpYaml)).toBe(".5e2");
    const mergedDotExp = mergeBazarrConfig(dotExpYaml, opts, { syncCredentials: true });
    expect(mergedDotExp).toContain('apikey: ".5e2"');
    expect(mergedDotExp).toContain("password: .5e2");
    expect(mergedDotExp).not.toContain("5.0e+1");

    const unquotedMergeValYaml = "auth: {type: form, apikey: <<}\n";
    expect(readExistingBazarrApiKey(unquotedMergeValYaml)).toBeUndefined();
    expect(validateBazarrAuthConfig(unquotedMergeValYaml).ok).toBe(false);
    expect(() =>
      mergeBazarrConfig(unquotedMergeValYaml, opts, { syncCredentials: true }),
    ).toThrow(/unquoted '<<'/i);
    const quotedMergeValYaml = 'auth: {type: form, apikey: "<<"}\n';
    expect(validateBazarrAuthConfig(quotedMergeValYaml).ok).toBe(true);
    expect(mergeBazarrConfig(quotedMergeValYaml, opts, { syncCredentials: true })).toContain(
      'apikey: "<<"',
    );

    // Pinned Dynaconf 3.2.13 converter prefix matching: `@int`, `@integer`, `@stranger`,
    // `@nullify` trigger converter dispatch while `@upper` (not in 3.2.13) is literal.
    for (const directiveUser of ["@int", "@integer", "@stranger", "@nullify", "@none", "@str", "@format", "@bool", "@del"]) {
      expect(ADMIN_USERNAME_RE.test(directiveUser)).toBe(false);
      expect(isDynaconfConverterDirective(directiveUser)).toBe(true);
    }
    expect(isDynaconfConverterDirective("@upper")).toBe(false);
    expect(ADMIN_USERNAME_RE.test("admin@example.com")).toBe(true);
    expect(isDynaconfConverterDirective("admin@example.com")).toBe(false);

    // validateBazarrAuthConfig and mergeBazarrConfig reject unresolved aliases (`*missing`),
    // invalid merge sources (`<<: 123`), unsupported explicit tags (`!custom`), invalid tagged
    // scalars/collections (`!!int bad`, `!!binary YQ`, `!!pairs [one]`, `!!omap [one]`,
    // `!!bool maybe`, `!!timestamp 2026-02-31`), invalid implicit scalars (`2026-02-31`, `=`),
    // non-string `general.secrets_encryption_key`, converter-prefixed Flask secrets (`@integer`),
    // and numeric auth.type (`123`) cleanly without throwing on BigInt.
    for (const invalidConstructionYaml of [
      "auth:\n  type: form\n  username: *missing\n  apikey: abc\n",
      "auth:\n  type: form\n  apikey: abc\n  <<: 123\n",
      "auth:\n  type: !custom form\n  apikey: abc\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!int bad\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!binary YQ\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!pairs [one]\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!pairs [{}]\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!pairs\n    -\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!pairs\n    - # comment\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!omap [one]\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!omap [{}]\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!omap\n    -\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!omap [{1: a}, {true: b}]\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!omap [{0: a}, {false: b}]\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!omap [{1: a}, {1.0: b}]\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!omap [{1e21: a}, {1000000000000000000000: b}]\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!omap [{.nan: a}, {.nan: b}]\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!omap [{.NaN: a}, {.nan: b}]\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!omap [{<<: {a: b}}]\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!pairs [{<<: {a: b}}]\n",
      "auth:\n  type: form\n  apikey: abc\nprovider: {1: a, true: b}\n",
      "auth:\n  type: form\n  apikey: abc\nprovider: {0: a, false: b}\n",
      "auth:\n  type: form\n  apikey: abc\nprovider: {1: a, 1.0: b}\n",
      "auth:\n  type: form\n  apikey: abc\nprovider: {.nan: a, .NaN: b}\n",
      "auth:\n  type: form\n  apikey: abc\nprovider: !!set {1: null, true: null}\n",
      "auth:\n  type: form\n  apikey: abc\nprovider: {[1]: a, [true]: b}\n",
      "auth:\n  type: form\n  apikey: abc\nprovider: {[[1]]: a}\n",
      "auth:\n  type: form\n  apikey: abc\nprovider: {{a: 1}: b}\n",
      "auth:\n  type: form\n  apikey: abc\na: &a {x: 1}\nb: &b {y: 2}\nc:\n  <<: *a\n  <<: *b\n",
      "auth:\n  type: form\n  apikey: abc\nprovider: {!!pairs []: a, []: b}\n",
      "auth:\n  type: form\n  apikey: abc\nprovider: {!!pairs [{1: a}]: x, !!pairs [{true: a}]: y}\n",
      "auth:\n  type: form\n  apikey: abc\nprovider: {!!pairs [{a: [1]}]: x}\n",
      "auth:\n  type: form\n  apikey: abc\ne: &e {a: 1}\nprovider: !!omap [ *e, {a: 2} ]\n",
      "auth:\n  type: form\n  apikey: abc\ne: &e {a: 1, b: 2}\nprovider: !!omap [ *e ]\n",
      "auth:\n  type: form\n  apikey: abc\nprovider: !!pairs [ &a {{x: 1}: b} ]\nother: *a\n",
      "auth:\n  type: form\n  apikey: abc\nprovider: !!pairs [ &a !!map {{x: 1}: b} ]\nother: *a\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  <<: !!pairs [{{x: 1}: b}]\n",
      "auth:\n  type: form\n  apikey: abc\nentries: &e !!pairs [{{x: 1}: b}]\nprovider:\n  <<: *e\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  <<: !!pairs [!!map {{x: 1}: b}]\n",
      "defaults: {&m <<: {abc: 1}}\nauth: {type: form, apikey: abc}\nprovider: {*m : !!pairs [{{x: 1}: b}]}\n",
      "defaults: {&m <<: {abc: 1}}\nauth: {type: form, apikey: abc}\nprovider: {*m : 123}\n",
      "defaults: {&m <<: {abc: 1}}\nauth: {type: form, apikey: abc}\nprovider: {*m : [123]}\n",
      "defaults: {&m <<: {abc: 1}}\nauth: {type: form, apikey: abc}\nprovider: {a: *m}\n",
      "defaults: {&m <<: {abc: 1}}\nauth: {type: form, apikey: abc}\nprovider: [*m]\n",
      "defaults: {&m <<: {abc: 1}}\nauth: {type: form, apikey: abc}\nprovider: !!omap [{*m : {a: 1}}]\n",
      "defaults: {&m <<: {abc: 1}}\nauth: {type: form, apikey: abc}\nprovider: !!pairs [{*m : {a: 1}}]\n",
      "defaults: {&m <<: {abc: 1}}\nauth: {type: form, apikey: abc}\nprovider:\n  <<: {a: 1}\n  *m : {b: 2}\n",
      "!!set {auth: null}\n",
      "auth: !!set {type: null, apikey: null}\n",
      "auth: {type: form, apikey: abc}\ngeneral: !!set {}\n",
      "auth: {type: form, apikey: abc}\nsonarr: !!set {}\n",
      "auth: {type: form, apikey: abc}\nradarr: !!set {}\n",
      "s: &s !!set {type: null, apikey: null}\nauth: *s\n",
      "s: &s !!set {}\nauth: {type: form, apikey: abc}\ngeneral: *s\n",
      "d: &d {general: !!set {}}\n<<: *d\nauth: {type: form, apikey: abc}\n",
      "d: &d {auth: !!set {type: null, apikey: null}}\n<<: *d\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!bool maybe\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!bool |\n    no\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!bool |-\n    no \n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!timestamp 2026-02-31\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!timestamp 0001-01-01T00:00:00+01:00\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!timestamp 9999-12-31T23:30:00-01:00\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: !!timestamp 2026-01-01T23:59:59.9999999Z\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: 2026-01-01T23:59:59.9999999Z\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: 2026-02-31\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: 0001-02-29\n",
      "auth:\n  type: form\n  apikey: abc\nprovider:\n  value: =\n",
      "auth:\n  type: form\n  apikey: abc\ngeneral:\n  secrets_encryption_key: 123\n",
    ]) {
      expect(validateBazarrAuthConfig(invalidConstructionYaml).ok).toBe(false);
      expect(() =>
        mergeBazarrConfig(invalidConstructionYaml, opts, { syncCredentials: true }),
      ).toThrow();
    }

    // Explicitly binary-tagged auth.type (`!!binary form`) and binary-tagged mapping keys
    // (`!!binary type: form`) are rejected by auth validation and auth readers (Dynaconf
    // constructs bytes, not "form" / "type"), and repaired cleanly during mergeBazarrConfig.
    const binaryAuthTypeYaml = "auth:\n  type: !!binary form\n  apikey: abc\n";
    expect(validateBazarrAuthConfig(binaryAuthTypeYaml).ok).toBe(false);
    expect(readExistingBazarrAuthType(binaryAuthTypeYaml)).toBeUndefined();
    const repairedBinaryAuthType = mergeBazarrConfig(binaryAuthTypeYaml, opts, {
      syncCredentials: true,
    });
    expect(validateBazarrAuthConfig(repairedBinaryAuthType).ok).toBe(true);
    expect(readExistingBazarrAuthType(repairedBinaryAuthType)).toBe("form");
    expect(repairedBinaryAuthType).not.toContain("!!binary");

    const binaryAuthKeyYaml = "auth:\n  !!binary type: form\n  apikey: abc\n";
    expect(validateBazarrAuthConfig(binaryAuthKeyYaml).ok).toBe(false);
    expect(readExistingBazarrAuthType(binaryAuthKeyYaml)).toBeUndefined();
    expect(() =>
      mergeBazarrConfig(binaryAuthKeyYaml, opts, { syncCredentials: true }),
    ).toThrow(/non-string explicitly tagged key/i);

    const inheritedWithBinaryKeyYaml = "auth:\n  <<: {type: basic}\n  !!binary type: form\n  apikey: abc\n";
    expect(validateBazarrAuthConfig(inheritedWithBinaryKeyYaml).ok).toBe(false);
    expect(readExistingBazarrAuthType(inheritedWithBinaryKeyYaml)).toBeUndefined();

    // Explicitly string-tagged `!!str <<` keys are literal string keys, never YAML merge
    // instructions (both inside managed sections and at the root).
    const strTaggedMergeSection = "auth:\n  apikey: abc\n  !!str <<: {type: form}\n";
    expect(validateBazarrAuthConfig(strTaggedMergeSection).ok).toBe(false);
    expect(readExistingBazarrAuthType(strTaggedMergeSection)).toBeUndefined();
    const strTaggedMergeRoot = "!!str <<: {auth: {type: form, apikey: abc}}\n";
    expect(validateBazarrAuthConfig(strTaggedMergeRoot).ok).toBe(false);
    expect(readExistingBazarrAuthType(strTaggedMergeRoot)).toBeUndefined();

    // Valid Dynaconf 3.2.13 explicit tags and implicit dates (`!!int 1_000`, `!!float 1_000.5`,
    // `!!float 1`, `!!bool yes`, `!!bool no`, chomped `!!bool |- no`, `!!timestamp` with
    // microseconds and midnight UTC preserved verbatim, `0001-01-01`, `!!binary "YQ=="`,
    // `!!pairs`/`!!omap` including trailing commas) pass validation, survive mergeBazarrConfig
    // without precision loss or boolean inversion, and pass re-validation.
    for (const [snippet, expectedSubstr] of [
      ["provider:\n  v: !!int 1_000\n", "!!int 1_000"],
      ["provider:\n  v: !!float 1_000.5\n", "!!float 1_000.5"],
      ["provider:\n  v: !!float 1\n", "!!float 1"],
      ["provider:\n  v: !!bool yes\n", "!!bool true"],
      ["provider:\n  v: !!bool no\n", "!!bool false"],
      ["provider:\n  v: !!bool |-\n    no\n", "!!bool false"],
      ["provider:\n  v: !!timestamp 2026-01-01\n", "!!timestamp 2026-01-01"],
      [
        "provider:\n  v: !!timestamp 2026-01-01T10:11:12.123456Z\n",
        "!!timestamp 2026-01-01T10:11:12.123456Z",
      ],
      [
        "provider:\n  v: !!timestamp 2026-01-01T00:00:00Z\n",
        "!!timestamp 2026-01-01T00:00:00Z",
      ],
      ["provider:\n  v: 0001-01-01\n", "0001-01-01"],
      ['provider:\n  v: !!binary "YQ=="\n', "YQ=="],
      ["provider:\n  v: !!pairs [{a: 1}, {b: 2}]\n", "!!pairs"],
      ["provider:\n  v: !!pairs [{a: 1},]\n", "!!pairs"],
      ["provider:\n  v: !!pairs [{1: a}, {true: b}]\n", "!!pairs"],
      ['provider:\n  v: !!pairs [{"<<": {a: b}}]\n', "!!pairs"],
      ["provider:\n  v: !!pairs\n    - a: 1\n    # trailing comment\n", "!!pairs"],
      ["provider:\n  v: !!omap [{a: 1}, {b: 2}]\n", "!!omap"],
      ["provider:\n  v: !!omap [{a: 1},]\n", "!!omap"],
      ['provider:\n  v: !!omap [{1: a}, {"1": b}]\n', "!!omap"],
      ["provider:\n  v: !!omap [{!!binary YWJj: a}, {YWJj: b}]\n", "!!omap"],
      ['provider:\n  v: !!omap [{2024-01-01: a}, {"2024-01-01": b}]\n', "!!omap"],
      ["provider:\n  v: !!omap [{!!str <<: {a: b}}]\n", "!!omap"],
      ["provider:\n  v: !!omap [{!!str <<: 2}]\n", '!!str "<<": 2'],
      ["provider:\n  v: !!omap [{!!str <<: [1, 2]}]\n", '!!str "<<"'],
      ["provider:\n  v: !!pairs [{!!str <<: 2}]\n", '!!str "<<": 2'],
      ["provider:\n  v: !!pairs [{!!str <<: [1, 2]}]\n", '!!str "<<"'],
      ["provider: {!!str <<: 2}\n", '!!str "<<": 2'],
      ["provider: {!!str <<: [1, 2]}\n", '!!str "<<"'],
      ["provider: {!!str <<: {a: b}}\n", '!!str "<<"'],
      ["provider:\n  v: !!omap\n    - a: 1\n    # trailing comment\n", "!!omap"],
      ["provider: !!omap\n  # before a\n  - {a: 1} # keep me\n  - {b: 2}\n", "# keep me"],
      ["provider: !!omap [\n  # before a\n  {a: 1}, # keep flow\n  {b: 2}\n]\n", "# keep flow"],
      ['provider: {1: a, "1": b}\n', '"1": b'],
      ['provider: {2024-01-01: a, "2024-01-01": b}\n', '"2024-01-01": b'],
      ["provider: {!!binary YWJj: a, YWJj: b}\n", "!!binary YWJj"],
      ["provider: !!set {!!binary YWJj: null, YWJj: null}\n", "!!set"],
      ['provider: {[1]: a, ["1"]: b}\n', '"1"'],
      ["a: &a {x: 1}\nc:\n  <<: *a\n  x: 2\n", "x: 2"],
      ["a: &a {x: 1}\nc:\n  <<: *a\n  !!str <<: 2\n", '!!str "<<": 2'],
      ["first: &a {x: 0}\nprovider: !!omap [ &a {x: 1} ]\nother: *a\n", "&a { x: 1 }"],
      ["provider: !!omap [ &a {x: 1} ]\nother: *a\n", "&a { x: 1 }"],
      ["first: &a {x: 0}\nprovider: !!pairs [ &a {x: 1} ]\nother: *a\n", "&a { x: 1 }"],
      ["e: &e {a: 1}\nprovider: !!omap [ *e ]\n", "*e"],
      ["provider: !!pairs [{{x: 1}: b}]\n", "!!pairs"],
      ["provider: !!pairs [!!map {{x: 1}: b}]\n", "!!pairs"],
      ["provider:\n  <<: !!pairs [{x: b}]\n", "!!pairs"],
      ["entries: &e !!pairs [{x: b}]\nprovider:\n  <<: *e\n", "*e"],
      ['defaults: {&m "<<": 1}\nprovider: {*m : 2}\n', "*m"],
      ["defaults: {&m !!str <<: 1}\nprovider: {*m : 2}\n", "*m"],
      ["provider: !!set {a: null, b: null}\n", "!!set"],
    ] as const) {
      const validTagYaml = `auth:\n  type: form\n  apikey: abc\n${snippet}`;
      expect(validateBazarrAuthConfig(validTagYaml).ok).toBe(true);
      const mergedTagYaml = mergeBazarrConfig(validTagYaml, opts, { syncCredentials: true });
      expect(mergedTagYaml).not.toContain(".nan");
      expect(mergedTagYaml).toContain(expectedSubstr);
      expect(validateBazarrAuthConfig(mergedTagYaml).ok).toBe(true);
    }
    // Reused anchor inside !!omap / !!pairs stays on the entry mapping so Dynaconf
    // keeps `other: *a` bound to `{x: 1}` (not the earlier `first: &a {x: 0}`).
    for (const tag of ["!!omap", "!!pairs"] as const) {
      const anchoredOmapYaml = `auth: {type: form, apikey: abc}\nfirst: &a {x: 0}\nprovider: ${tag} [ &a {x: 1} ]\nother: *a\n`;
      const mergedAnchored = mergeBazarrConfig(anchoredOmapYaml, opts, { syncCredentials: true });
      expect(mergedAnchored).toContain(`provider: ${tag} [ &a { x: 1 } ]`);
      expect(mergedAnchored).toContain("other: *a");
      expect(validateBazarrAuthConfig(mergedAnchored).ok).toBe(true);
    }
    // Merge expansion deduplicates inherited vs explicit keys using Python-equivalent equality
    // AND preserves Dynaconf's first-inserted key type while applying the winning value:
    // `<<: {1: a}` + explicit `true: b` -> `{1: 'b'}`; `<<: [{1: x}, {true: y}]` -> `{true: 'x'}`.
    const mergePyEqExplicit = "auth:\n  type: form\n  apikey: abc\n  <<: {1: a}\n  true: b\n";
    expect(validateBazarrAuthConfig(mergePyEqExplicit).ok).toBe(true);
    const mergedPyEqExplicit = mergeBazarrConfig(mergePyEqExplicit, opts, { syncCredentials: true });
    expect(validateBazarrAuthConfig(mergedPyEqExplicit).ok).toBe(true);
    expect(mergedPyEqExplicit).toContain("1: b");
    expect(mergedPyEqExplicit).not.toContain("true: b");

    const mergePyEqSeq =
      "a: &a {1: x}\nb: &b {true: y}\nauth:\n  type: form\n  apikey: abc\n  <<: [*a, *b]\n";
    expect(validateBazarrAuthConfig(mergePyEqSeq).ok).toBe(true);
    const mergedPyEqSeq = mergeBazarrConfig(mergePyEqSeq, opts, { syncCredentials: true });
    expect(validateBazarrAuthConfig(mergedPyEqSeq).ok).toBe(true);
    const parsedPyEqSeq = YAML.parse(mergedPyEqSeq, { merge: true });
    expect(parsedPyEqSeq.auth["true"]).toBe("x");
    expect(parsedPyEqSeq.auth["1"]).toBeUndefined();

    // Rescues an anchor on an explicit key when replaced by the first-inserted merged key type,
    // and preserves explicit-key comments (`# important notes`) across key-type replacement.
    const mergeAnchoredKey =
      "auth:\n  type: form\n  apikey: abc\n  <<: {1: a}\n  # important notes\n  &k true: b\nother: *k\n";
    const mergedAnchoredKey = mergeBazarrConfig(mergeAnchoredKey, opts, { syncCredentials: true });
    expect(validateBazarrAuthConfig(mergedAnchoredKey).ok).toBe(true);
    expect(mergedAnchoredKey).toContain("# important notes");
    const parsedAnchoredKey = YAML.parse(mergedAnchoredKey, { merge: true });
    expect(parsedAnchoredKey.auth["1"]).toBe("b");
    expect(parsedAnchoredKey.other).toBe(true);

    // Aliased merge keys (`&m <<` / `*m`) resolve across validation, auth readers, and expansion.
    const aliasedMergeAuth = "defaults: {&m <<: {abc: 1}}\nauth: {*m : {type: form, apikey: abc}}\n";
    expect(validateBazarrAuthConfig(aliasedMergeAuth).ok).toBe(true);
    expect(readExistingBazarrAuthType(aliasedMergeAuth)).toBe("form");
    const mergedAliasedAuth = mergeBazarrConfig(aliasedMergeAuth, opts, { syncCredentials: true });
    expect(validateBazarrAuthConfig(mergedAliasedAuth).ok).toBe(true);
    expect(readExistingBazarrAuthType(mergedAliasedAuth)).toBe("form");

    const aliasedMergeRescued =
      "auth: {&m <<: {type: form, apikey: abc}}\nprovider:\n  foo: 2\n  # keep me\n  *m : {x: 1}\n";
    expect(validateBazarrAuthConfig(aliasedMergeRescued).ok).toBe(true);
    const mergedAliasedRescued = mergeBazarrConfig(aliasedMergeRescued, opts, { syncCredentials: true });
    expect(validateBazarrAuthConfig(mergedAliasedRescued).ok).toBe(true);
    expect(mergedAliasedRescued).toContain("# keep me");
    expect(YAML.parse(mergedAliasedRescued, { merge: true }).provider).toEqual({ foo: 2, x: 1 });
    expect(readExistingBazarrAuthType("auth: !!set {type: null, apikey: null}\n")).toBeUndefined();
    expect(readExistingBazarrAuthType("auth: {type: form, type: null, apikey: abc}\n")).toBeUndefined();
    const numTypeCheck = validateBazarrAuthConfig("auth:\n  type: 123\n  apikey: abc\n");
    expect(numTypeCheck.ok).toBe(false);
    if (!numTypeCheck.ok) {
      expect(numTypeCheck.reason).toContain("123");
    }

    // readExistingBazarrFlaskSecret and validateBazarrAuthConfig reject converter-prefixed
    // Flask secrets (`@integer`), and mergeBazarrConfig replaces them with opts.flaskSecretKey.
    const badFlaskYaml =
      'auth:\n  type: form\n  apikey: abc\ngeneral:\n  flask_secret_key: "@integer"\n';
    expect(validateBazarrAuthConfig(badFlaskYaml).ok).toBe(false);
    expect(readExistingBazarrFlaskSecret(badFlaskYaml)).toBeUndefined();
    const repairedFlaskYaml = mergeBazarrConfig(badFlaskYaml, opts, { syncCredentials: true });
    expect(repairedFlaskYaml).not.toContain("@integer");
    expect(readExistingBazarrFlaskSecret(repairedFlaskYaml)).toBe(opts.flaskSecretKey);

    // Plaintext directive usernames in existing config.yaml fail validateBazarrAuthConfig
    // and never verify as matching credentials.
    const directiveUsernameYaml = `auth:\n  type: form\n  username: "@int"\n  password: "${opts.passwordHash}"\n  apikey: abc\n`;
    expect(validateBazarrAuthConfig(directiveUsernameYaml).ok).toBe(false);
    expect(
      bazarrConfigMatchesPasswordHash(directiveUsernameYaml, opts.passwordHash, "form", "@int"),
    ).toBe(false);

    // Conflicting Dynaconf top-level overrides (`AUTH:`, `auth.type:`, `auth__type:`,
    // ` auth :`) are rejected consistently across section conflict detection, auth validation,
    // auth.type reading, credential verification, and mergeBazarrConfig.
    for (const [yamlText, expectedConflict] of [
      ["auth: {type: form, apikey: abc}\nAUTH: {type: basic, apikey: xyz}\n", "AUTH"],
      ["auth: {type: form, username: admin, password: hash, apikey: abc}\nauth.type: null\n", "auth.type"],
      ["auth: {type: form, username: admin, password: hash, apikey: abc}\nauth__type: null\n", "auth__type"],
      ['auth: {type: form, apikey: abc}\n" auth ": {type: null}\n', " auth "],
    ] as const) {
      expect(findConflictingBazarrSections(yamlText)).toEqual([expectedConflict]);
      expect(validateBazarrAuthConfig(yamlText).ok).toBe(false);
      expect(readExistingBazarrAuthType(yamlText)).toBeUndefined();
      expect(bazarrConfigMatchesPasswordHash(yamlText, "hash", "form", "admin")).toBe(false);
      expect(() =>
        mergeBazarrConfig(yamlText, opts, { syncCredentials: true }),
      ).toThrow(/conflicting top-level key\(s\)/i);
    }

    // Aliased mapping keys (`*k: null`) are materialized before mutation so no duplicate
    // keys are emitted and auth.type: null is preserved.
    const aliasedKeyYaml = "key: &k type\nauth:\n  *k : null\n  apikey: abc\n";
    const mergedAliasedKey = mergeBazarrConfig(aliasedKeyYaml, opts, { syncCredentials: true });
    const parsedAliasedKey = YAML.parse(mergedAliasedKey, { merge: true });
    expect(parsedAliasedKey.auth.type).toBeNull();
    expect(parsedAliasedKey.auth.apikey).toBe("abc");
    expect(mergedAliasedKey).not.toContain("*k");

    // Replacing anchored collections (`apikey: &a [foo]`) or invalid anchored sections
    // (`general: &a null`) rescues external aliases instead of leaving dangling anchors.
    const anchoredCollectionYaml = "auth:\n  type: form\n  apikey: &a [foo]\nother: *a\n";
    const parsedAnchoredCollection = YAML.parse(
      mergeBazarrConfig(anchoredCollectionYaml, opts, { syncCredentials: true }),
      { merge: true },
    );
    expect(parsedAnchoredCollection.auth.apikey).toBe(opts.bazarrApiKey);
    expect(parsedAnchoredCollection.other).toEqual(["foo"]);

    const anchoredBadSectionYaml = "auth: {type: form, apikey: good}\ngeneral: &a null\nother: *a\n";
    const parsedAnchoredBadSection = YAML.parse(
      mergeBazarrConfig(anchoredBadSectionYaml, opts, { syncCredentials: true }),
      { merge: true },
    );
    expect(parsedAnchoredBadSection.other).toBeNull();
    expect(parsedAnchoredBadSection.general.setup_complete).toBe(true);

    // Port validation enforces Bazarr+'s 1..65535 integer range (preserving `9_999`, replacing `65536`),
    // and whitespace-only credentials are replaced even when syncCredentials is false.
    const portAndBlankYaml = [
      "auth:",
      "  type: form",
      "  apikey: keep-key",
      '  username: "   "',
      '  password: "   "',
      "sonarr:",
      "  ip: remote",
      "  port: 9_999",
      "radarr:",
      "  port: 65536",
      "",
    ].join("\n");
    const mergedPortBlank = mergeBazarrConfig(portAndBlankYaml, opts, { syncCredentials: false });
    expect(mergedPortBlank).toContain("port: 9_999");
    expect(mergedPortBlank).toContain("port: 7878");
    expect(mergedPortBlank).not.toContain("65536");
    expect(
      bazarrConfigMatchesPasswordHash(mergedPortBlank, opts.passwordHash, "form", opts.username),
    ).toBe(true);

    // Truthy non-string or blank auth.apikey (`!!int 123`, `!!bool true`, `"   "`) is replaced
    // even when forceApiKey is false (normal reconfigure with existing state.api_keys.bazarr).
    for (const badApiKey of ["!!int 123", "!!bool true", '"   "']) {
      const fixedKeyYaml = mergeBazarrConfig(
        `auth:\n  type: form\n  apikey: ${badApiKey}\n`,
        opts,
        { forceApiKey: false, syncCredentials: true },
      );
      expect(readExistingBazarrApiKey(fixedKeyYaml)).toBe(opts.bazarrApiKey);
      expect(fixedKeyYaml).toContain(`apikey: "${opts.bazarrApiKey}"`);
    }
    expect(
      mergeBazarrConfig(
        "auth:\n  type: form\n  username: admin\n  password: pbkdf2:old:hash\n  session_generation: 1_000\n",
        opts,
        { syncCredentials: true },
      ),
    ).toContain("session_generation: 1001");
    expect(
      mergeBazarrConfig(
        "auth:\n  type: form\n  username: admin\n  password: pbkdf2:old:hash\n  session_generation: 0b1101\n",
        opts,
        { syncCredentials: true },
      ),
    ).toContain("session_generation: 14");

    // Fernet-encrypted legacy username with leading/trailing spaces preserves whitespace verbatim.
    const encryptFernet = (plaintext: string, masterKey: string): string => {
      const derived = createHash("sha256").update(masterKey, "utf-8").digest();
      const signingKey = derived.subarray(0, 16);
      const encryptionKey = derived.subarray(16, 32);
      const iv = randomBytes(16);
      const cipher = createCipheriv("aes-128-cbc", encryptionKey, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf-8"), cipher.final()]);
      const ts = Buffer.alloc(8);
      ts.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)));
      const payload = Buffer.concat([Buffer.from([0x80]), ts, iv, ciphertext]);
      const mac = createHmac("sha256", signingKey).update(payload).digest();
      return (
        "enc:v1:" +
        Buffer.concat([payload, mac])
          .toString("base64")
          .replace(/\+/g, "-")
          .replace(/\//g, "_")
      );
    };
    const mk = "test-master-key-whitespace-check";
    const paddedHash = bazarrPbkdf2Hash("  Spaced Pass!  ");
    const encUserYaml = [
      "auth:",
      "  type: form",
      `  username: "${encryptFernet("  legacy user  ", mk)}"`,
      `  password: "${encryptFernet(paddedHash, mk)}"`,
      "general:",
      `  secrets_encryption_key: "${mk}"`,
      "",
    ].join("\n");
    expect(bazarrConfigMatchesPasswordHash(encUserYaml, paddedHash, "form", "  legacy user  ")).toBe(true);
    expect(bazarrConfigMatchesPasswordHash(encUserYaml, paddedHash, "form", "legacy user")).toBe(false);
    expect(bazarrConfigMatchesAdminPassword(encUserYaml, "  Spaced Pass!  ", "  legacy user  ", "form")).toBe(true);
    expect(
      validateExistingBazarrApiKeyForHttp(
        `auth:\n  type: form\n  apikey: "${encryptFernet("   ", mk)}"\ngeneral:\n  secrets_encryption_key: "${mk}"\n`,
      ).ok,
    ).toBe(false);
    expect(
      validateExistingBazarrApiKeyForHttp(
        `auth:\n  type: form\n  apikey: "${encryptFernet("valid-fernet-key-123", mk)}"\ngeneral:\n  secrets_encryption_key: "${mk}"\n`,
      ).ok,
    ).toBe(true);
    expect(bazarrConfigMatchesAdminPassword(encUserYaml, "  Spaced Pass!  ", "legacy user", "form")).toBe(false);
    // mergeBazarrConfig refuses to downgrade an enabled auth.type to null even on a TOCTOU race.
    expect(() =>
      mergeBazarrConfig("auth:\n  type: basic\n", { ...opts, authType: null }),
    ).toThrow(/Refusing to downgrade existing Bazarr auth\.type/);

    // bazarrConfigMatchesPasswordHash and bazarrConfigMatchesAdminPassword enforce
    // exact 64-hex PBKDF2 digests, expectedAuthType, and expectedUsername (failing
    // closed on auth.type: null unless expectedAuthType === null), and forceAuthType
    // restores enabled auth during Step 10 re-apply or resume.
    const realHash = bazarrPbkdf2Hash("Round51Pass!");
    expect(verifyBazarrPbkdf2Hash("Round51Pass!", realHash)).toBe(true);
    expect(verifyBazarrPbkdf2Hash("WrongPass!", realHash)).toBe(false);
    expect(verifyBazarrPbkdf2Hash("Round51Pass!", realHash.slice(0, -2))).toBe(false);
    expect(verifyBazarrPbkdf2Hash("Round51Pass!", `${realHash}aa`)).toBe(false);
    expect(verifyBazarrPbkdf2Hash("Round51Pass!", "pbkdf2:nothex:deadbeef")).toBe(false);
    const formCfg = `auth:\n  type: form\n  username: "admin"\n  password: "${realHash}"\n`;
    const basicCfg = `auth:\n  type: basic\n  username: "admin"\n  password: "${realHash}"\n`;
    const nullCfg = "auth:\n  type: null\n";
    expect(bazarrConfigMatchesPasswordHash(formCfg, realHash, "form", "admin")).toBe(true);
    expect(bazarrConfigMatchesPasswordHash(formCfg, realHash, "form", "other")).toBe(false);
    expect(bazarrConfigMatchesPasswordHash(nullCfg, realHash, "form", "admin")).toBe(false);
    expect(bazarrConfigMatchesPasswordHash(nullCfg, realHash, null, "admin")).toBe(true);
    expect(bazarrConfigMatchesAdminPassword(formCfg, "Round51Pass!", "admin", "form")).toBe(true);
    expect(bazarrConfigMatchesAdminPassword(basicCfg, "Round51Pass!", "admin", "form")).toBe(false);
    expect(bazarrConfigMatchesAdminPassword(formCfg, "WrongPass!", "admin", "form")).toBe(false);
    expect(bazarrConfigMatchesAdminPassword(formCfg, "Round51Pass!", "other", "form")).toBe(false);
    expect(bazarrConfigMatchesAdminPassword(nullCfg, "AnyPass!", "admin", "form")).toBe(false);
    expect(bazarrConfigMatchesAdminPassword(nullCfg, "AnyPass!", "admin", undefined)).toBe(false);
    expect(bazarrConfigMatchesAdminPassword(nullCfg, "AnyPass!", "admin", null)).toBe(true);
    expect(bazarrConfigMatchesAdminPassword(formCfg, "Round51Pass!", "admin", null)).toBe(false);
    const restoredFromNull = mergeBazarrConfig(nullCfg, { ...opts, passwordHash: realHash }, {
      syncCredentials: true,
      forceAuthType: "form",
    });
    expect(bazarrConfigMatchesPasswordHash(restoredFromNull, realHash, "form", "admin")).toBe(true);

    // validateBazarrAuthConfig requires a YAML mapping with explicit form, basic, or null auth.type.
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
