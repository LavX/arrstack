import { describe, test, expect } from "bun:test";
import {
  buildStateFromWizard,
  safeSystemId,
  type WizardState,
} from "../../../src/ui/wizard/useWizardState.js";

describe("safeSystemId (PUID/PGID must never be 0)", () => {
  test("clamps 0 (root) to 1000 so LSIO containers don't run as root", () => {
    expect(safeSystemId(0)).toBe(1000);
  });
  test("clamps undefined to 1000", () => {
    expect(safeSystemId(undefined)).toBe(1000);
  });
  test("passes through a normal non-zero uid/gid", () => {
    expect(safeSystemId(1000)).toBe(1000);
    expect(safeSystemId(1001)).toBe(1001);
    expect(safeSystemId(65534)).toBe(65534);
  });
});

function makeWizardState(overrides: Partial<WizardState> = {}): WizardState {
  return {
    storageRoot: "/data",
    extraPaths: "",
    adminUsername: "admin",
    adminPassword: "test-pass",
    detectedGpus: [],
    gpuVendor: "none",
    renderGid: null,
    videoGid: null,
    services: [],
    remoteMode: "none",
    remoteDomain: "",
    remoteToken: "",
    localDnsEnabled: false,
    localDnsTld: "local",
    timezone: "Europe/Budapest",
    puid: 1000,
    pgid: 1000,
    vpnMode: "none",
    vpnProvider: "mullvad",
    vpnPrivateKey: "",
    vpnAddresses: "",
    vpnCountries: "",
    vpnEndpointIp: "",
    vpnEndpointPort: "",
    vpnServerPublicKey: "",
    subtitleLanguages: "en",
    hostname: "myserver",
    loading: false,
    ...overrides,
  } as WizardState;
}

describe("buildStateFromWizard", () => {
  test("produces valid State with schema_version 1", () => {
    const state = buildStateFromWizard(makeWizardState());
    expect(state.schema_version).toBe(1);
  });

  test("maps storage_root correctly", () => {
    const state = buildStateFromWizard(makeWizardState({ storageRoot: "/mnt/media" }));
    expect(state.storage_root).toBe("/mnt/media");
  });

  test("parses comma-separated extra_paths", () => {
    const state = buildStateFromWizard(
      makeWizardState({ extraPaths: "/mnt/hdd1, /mnt/hdd3" })
    );
    expect(state.extra_paths).toEqual(["/mnt/hdd1", "/mnt/hdd3"]);
  });

  test("trims whitespace from extra_paths entries", () => {
    const state = buildStateFromWizard(
      makeWizardState({ extraPaths: "  /mnt/a ,  /mnt/b  " })
    );
    expect(state.extra_paths).toEqual(["/mnt/a", "/mnt/b"]);
  });

  test("produces empty extra_paths when field is blank", () => {
    const state = buildStateFromWizard(makeWizardState({ extraPaths: "" }));
    expect(state.extra_paths).toEqual([]);
  });

  test("includes checked services in services_enabled", () => {
    const state = buildStateFromWizard(
      makeWizardState({
        services: [
          { id: "sonarr", name: "Sonarr", checked: true },
          { id: "radarr", name: "Radarr", checked: false },
        ],
      })
    );
    expect(state.services_enabled).toContain("sonarr");
    expect(state.services_enabled).not.toContain("radarr");
  });

  test("excludes unchecked services from services_enabled", () => {
    const state = buildStateFromWizard(
      makeWizardState({
        services: [
          { id: "jellyfin", name: "Jellyfin", checked: false },
          { id: "prowlarr", name: "Prowlarr", checked: true },
        ],
      })
    );
    expect(state.services_enabled).toContain("prowlarr");
    expect(state.services_enabled).toContain("caddy"); // always auto-added
    expect(state.services_enabled).not.toContain("jellyfin"); // unchecked
  });

  test("sets admin username", () => {
    const state = buildStateFromWizard(makeWizardState({ adminUsername: "lavx" }));
    expect(state.admin.username).toBe("lavx");
  });

  test("sets install_dir to ~/arrstack", () => {
    const state = buildStateFromWizard(makeWizardState());
    expect(state.install_dir).toContain("arrstack");
  });

  test("sets timezone", () => {
    const state = buildStateFromWizard(makeWizardState({ timezone: "America/New_York" }));
    expect(state.timezone).toBe("America/New_York");
  });

  test("sets puid and pgid", () => {
    const state = buildStateFromWizard(makeWizardState({ puid: 1001, pgid: 1002 }));
    expect(state.puid).toBe(1001);
    expect(state.pgid).toBe(1002);
  });

  test("sets gpu vendor", () => {
    const state = buildStateFromWizard(
      makeWizardState({
        gpuVendor: "intel",
        detectedGpus: [{ vendor: "intel", name: "UHD 630", pciId: "8086:1234" }],
      })
    );
    expect(state.gpu.vendor).toBe("intel");
  });

  test("sets gpu device_name from detected GPU matching vendor", () => {
    const state = buildStateFromWizard(
      makeWizardState({
        gpuVendor: "amd",
        detectedGpus: [{ vendor: "amd", name: "RX 580", pciId: "1002:abcd" }],
      })
    );
    expect(state.gpu.device_name).toBe("RX 580");
  });

  test("omits gpu device_name when no GPU matches vendor", () => {
    const state = buildStateFromWizard(
      makeWizardState({ gpuVendor: "none", detectedGpus: [] })
    );
    expect(state.gpu.device_name).toBeUndefined();
  });

  test("sets render_gid and video_gid when provided", () => {
    const state = buildStateFromWizard(
      makeWizardState({ renderGid: 993, videoGid: 44 })
    );
    expect(state.gpu.render_gid).toBe(993);
    expect(state.gpu.video_gid).toBe(44);
  });

  test("omits render_gid and video_gid when null", () => {
    const state = buildStateFromWizard(
      makeWizardState({ renderGid: null, videoGid: null })
    );
    expect(state.gpu.render_gid).toBeUndefined();
    expect(state.gpu.video_gid).toBeUndefined();
  });

  test("sets remote_access mode none", () => {
    const state = buildStateFromWizard(makeWizardState({ remoteMode: "none" }));
    expect(state.remote_access.mode).toBe("none");
  });

  test("sets remote_access domain and token for duckdns (appends .duckdns.org)", () => {
    const state = buildStateFromWizard(
      makeWizardState({
        remoteMode: "duckdns",
        remoteDomain: "mystack",
        remoteToken: "abc123",
      })
    );
    expect(state.remote_access.mode).toBe("duckdns");
    expect(state.remote_access.domain).toBe("mystack.duckdns.org");
    expect(state.remote_access.token).toBe("abc123");
  });

  test("duckdns FQDN is not double-suffixed when user types it in full", () => {
    const state = buildStateFromWizard(
      makeWizardState({
        remoteMode: "duckdns",
        remoteDomain: "mystack.duckdns.org",
        remoteToken: "abc123",
      })
    );
    expect(state.remote_access.domain).toBe("mystack.duckdns.org");
  });

  test("omits remote domain/token when blank", () => {
    const state = buildStateFromWizard(
      makeWizardState({ remoteMode: "none", remoteDomain: "", remoteToken: "" })
    );
    expect(state.remote_access.domain).toBeUndefined();
    expect(state.remote_access.token).toBeUndefined();
  });

  test("sets local_dns enabled and tld", () => {
    const state = buildStateFromWizard(
      makeWizardState({ localDnsEnabled: true, localDnsTld: "home" })
    );
    expect(state.local_dns.enabled).toBe(true);
    expect(state.local_dns.tld).toBe("home");
  });

  test("sets vpn disabled when vpnMode is none", () => {
    const state = buildStateFromWizard(makeWizardState({ vpnMode: "none" }));
    expect(state.vpn.enabled).toBe(false);
    expect(state.vpn.provider).toBeUndefined();
  });

  test("when vpnMode=gluetun, provider is the chosen VPN service (not 'gluetun')", () => {
    const state = buildStateFromWizard(
      makeWizardState({
        vpnMode: "gluetun",
        vpnProvider: "mullvad",
        vpnPrivateKey: "kEY==",
        vpnAddresses: "10.64.222.21/32",
      })
    );
    expect(state.vpn.enabled).toBe(true);
    expect(state.vpn.provider).toBe("mullvad");
    expect(state.vpn.type).toBe("wireguard");
    expect(state.vpn.private_key).toBe("kEY==");
    expect(state.vpn.addresses).toBe("10.64.222.21/32");
  });

  test("nordvpn provider round-trips through state (built-in provider, no endpoint tuple)", () => {
    const state = buildStateFromWizard(
      makeWizardState({
        vpnMode: "gluetun",
        vpnProvider: "nordvpn",
        vpnPrivateKey: "NORDKEY==",
        vpnCountries: "Netherlands",
      })
    );
    expect(state.vpn.enabled).toBe(true);
    expect(state.vpn.provider).toBe("nordvpn");
    expect(state.vpn.type).toBe("wireguard");
    expect(state.vpn.private_key).toBe("NORDKEY==");
    expect(state.vpn.countries).toBe("Netherlands");
    expect(state.vpn.endpoint_ip).toBeUndefined();
    expect(state.vpn.server_public_key).toBeUndefined();
  });

  test("custom provider carries endpoint tuple and server pubkey", () => {
    const state = buildStateFromWizard(
      makeWizardState({
        vpnMode: "gluetun",
        vpnProvider: "custom",
        vpnPrivateKey: "k",
        vpnAddresses: "10.0.0.1/32",
        vpnEndpointIp: "203.0.113.7",
        vpnEndpointPort: "51820",
        vpnServerPublicKey: "PUB=",
      })
    );
    expect(state.vpn.provider).toBe("custom");
    expect(state.vpn.endpoint_ip).toBe("203.0.113.7");
    expect(state.vpn.endpoint_port).toBe(51820);
    expect(state.vpn.server_public_key).toBe("PUB=");
  });

  test("api_keys is an object", () => {
    const state = buildStateFromWizard(makeWizardState());
    expect(typeof state.api_keys).toBe("object");
  });

  test("generates api_key for service with apiKeyEnv in catalog", () => {
    // prowlarr has apiKeyEnv: PROWLARR__AUTH__APIKEY in the catalog
    const state = buildStateFromWizard(
      makeWizardState({
        services: [{ id: "prowlarr", name: "Prowlarr", checked: true }],
      })
    );
    expect(typeof state.api_keys["prowlarr"]).toBe("string");
    expect(state.api_keys["prowlarr"].length).toBeGreaterThan(0);
  });

  test("does not generate api_key for service without apiKeyEnv", () => {
    // qbittorrent has no apiKeyEnv
    const state = buildStateFromWizard(
      makeWizardState({
        services: [{ id: "qbittorrent", name: "qBittorrent", checked: true }],
      })
    );
    expect(state.api_keys["qbittorrent"]).toBeUndefined();
  });

  test("does not generate api_key for unchecked services", () => {
    const state = buildStateFromWizard(
      makeWizardState({
        services: [{ id: "prowlarr", name: "Prowlarr", checked: false }],
      })
    );
    expect(state.api_keys["prowlarr"]).toBeUndefined();
  });

  test("reuses a persisted api_key instead of rotating it on reconfigure", () => {
    const ws = makeWizardState({
      services: [{ id: "prowlarr", name: "Prowlarr", checked: true }],
    });
    const state = buildStateFromWizard(ws, {
      api_keys: { prowlarr: "EXISTING_KEY", bazarr: "BZ_KEY" },
    });
    // Rotating this would break Prowlarr<->arr cross-references.
    expect(state.api_keys["prowlarr"]).toBe("EXISTING_KEY");
    // Keys minted outside the catalog (Bazarr, no apiKeyEnv) carry over too.
    expect(state.api_keys["bazarr"]).toBe("BZ_KEY");
  });

  test("still generates a fresh key for a newly-added apiKeyEnv service", () => {
    const state = buildStateFromWizard(
      makeWizardState({ services: [{ id: "prowlarr", name: "Prowlarr", checked: true }] }),
      { api_keys: {} }, // resume with no prowlarr key yet
    );
    expect(typeof state.api_keys["prowlarr"]).toBe("string");
    expect(state.api_keys["prowlarr"].length).toBeGreaterThan(0);
  });

  test("carries persisted long-lived secrets (AES + flask) forward", () => {
    const state = buildStateFromWizard(makeWizardState(), {
      secrets: { translator_encryption_key: "AESKEY", bazarr_flask_secret: "FLASK" },
    });
    expect(state.secrets?.translator_encryption_key).toBe("AESKEY");
    expect(state.secrets?.bazarr_flask_secret).toBe("FLASK");
  });

  test("secrets defaults to an empty object on a fresh install", () => {
    const state = buildStateFromWizard(makeWizardState());
    expect(state.secrets).toEqual({});
  });

  test("auto-adds deunhealth when VPN routes qBittorrent (reboot self-heal)", () => {
    const state = buildStateFromWizard(
      makeWizardState({
        vpnMode: "gluetun",
        vpnProvider: "mullvad",
        vpnPrivateKey: "k",
        vpnAddresses: "10.0.0.1/32",
        services: [{ id: "qbittorrent", name: "qBittorrent", checked: true }],
      }),
    );
    expect(state.services_enabled).toContain("deunhealth");
  });

  test("does NOT add deunhealth without VPN", () => {
    const state = buildStateFromWizard(
      makeWizardState({
        vpnMode: "none",
        services: [{ id: "qbittorrent", name: "qBittorrent", checked: true }],
      }),
    );
    expect(state.services_enabled).not.toContain("deunhealth");
  });

  test("does NOT add deunhealth when qBittorrent isn't enabled", () => {
    const state = buildStateFromWizard(
      makeWizardState({
        vpnMode: "gluetun",
        vpnProvider: "mullvad",
        vpnPrivateKey: "k",
        vpnAddresses: "10.0.0.1/32",
        services: [{ id: "sonarr", name: "Sonarr", checked: true }],
      }),
    );
    expect(state.services_enabled).not.toContain("deunhealth");
  });

  test("enabling bazarr auto-adds flaresolverr only (no opensubtitles-scraper or ai-subtitle-translator)", () => {
    const state = buildStateFromWizard(
      makeWizardState({ services: [{ id: "bazarr", name: "Bazarr+", checked: true }] })
    );
    expect(state.services_enabled).not.toContain("opensubtitles-scraper");
    expect(state.services_enabled).not.toContain("ai-subtitle-translator");
    expect(state.services_enabled).not.toContain("bazarr-docker-proxy");
    expect(state.bazarr_managed_containers).toBe(false);
    expect(state.services_enabled).toContain("flaresolverr");
  });

  test("opting in to Bazarr+ Docker OCI auto-adds bazarr-docker-proxy when bazarr is checked", () => {
    const withBazarr = buildStateFromWizard(
      makeWizardState({
        bazarrManagedContainers: true,
        services: [{ id: "bazarr", name: "Bazarr+", checked: true }],
      }),
    );
    expect(withBazarr.bazarr_managed_containers).toBe(true);
    expect(withBazarr.services_enabled).toContain("bazarr-docker-proxy");

    const withoutBazarr = buildStateFromWizard(
      makeWizardState({
        bazarrManagedContainers: true,
        services: [{ id: "sonarr", name: "Sonarr", checked: true }],
      }),
    );
    expect(withoutBazarr.bazarr_managed_containers).toBe(false);
    expect(withoutBazarr.services_enabled).not.toContain("bazarr-docker-proxy");
  });

  test("preserves bazarr_legacy_translator_confirm_pending, bazarr_legacy_translator_removed_at, bazarr_providers_provisioned, bazarr_providers_pending_jobs, install_completed_at, and absolute install_dir across wizard reconfigure", () => {
    const existing = buildStateFromWizard(makeWizardState(), null, "/srv/alt");
    existing.bazarr_legacy_translator_confirm_pending = true;
    existing.bazarr_legacy_translator_removed_at = "2026-12-20T12:00:00.000Z";
    existing.bazarr_providers_provisioned = ["opensubtitles", "addic7ed"];
    existing.bazarr_providers_pending_jobs = { yifysubtitles: { job_id: 42, session: "sess-1" } };
    existing.install_completed_at = "2026-12-19T00:00:00.000Z";
    existing.bazarr_managed_containers = true;

    const rebuiltFromExisting = buildStateFromWizard(makeWizardState({ bazarrManagedContainers: true }), existing);
    expect(rebuiltFromExisting.install_dir).toBe("/srv/alt");
    expect(rebuiltFromExisting.bazarr_legacy_translator_confirm_pending).toBe(true);
    expect(rebuiltFromExisting.bazarr_legacy_translator_removed_at).toBe("2026-12-20T12:00:00.000Z");
    expect(rebuiltFromExisting.bazarr_providers_provisioned).toEqual(["opensubtitles", "addic7ed"]);
    expect(rebuiltFromExisting.bazarr_providers_pending_jobs).toEqual({
      yifysubtitles: { job_id: 42, session: "sess-1" },
    });
    expect(rebuiltFromExisting.install_completed_at).toBe("2026-12-19T00:00:00.000Z");

    // Relative CLI --install-dir resolves to an absolute path so compose mounts never break.
    const freshRel = buildStateFromWizard(makeWizardState(), null, "./rel-stack");
    expect(freshRel.install_dir.startsWith("/")).toBe(true);
    expect(freshRel.install_dir.endsWith("/rel-stack")).toBe(true);
  });

  test("installer_version is a non-empty string", () => {
    const state = buildStateFromWizard(makeWizardState());
    expect(typeof state.installer_version).toBe("string");
    expect(state.installer_version.length).toBeGreaterThan(0);
  });
});
