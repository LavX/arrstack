import { describe, expect, test } from "bun:test";
import { reconcileServices } from "../../src/state/reconcile.js";
import type { State } from "../../src/state/schema.js";

const BASE_STATE: State = {
  schema_version: 1,
  installer_version: "1.2.3",
  install_dir: "/opt/arrstack",
  storage_root: "/data",
  extra_paths: [],
  admin: { username: "admin" },
  services_enabled: ["sonarr", "radarr", "bazarr", "flaresolverr"],
  gpu: { vendor: "none" },
  remote_access: { mode: "none" },
  local_dns: { enabled: false, tld: "local", install_dnsmasq: true },
  vpn: { enabled: false },
  timezone: "UTC",
  puid: 1000,
  pgid: 1000,
  subtitle_languages: ["en"],
  api_keys: {},
  secrets: {},
};

describe("reconcileServices", () => {
  test("prunes retired Bazarr+ sidecars (ai-subtitle-translator, opensubtitles-scraper)", () => {
    const res = reconcileServices({
      ...BASE_STATE,
      services_enabled: ["bazarr", "flaresolverr", "ai-subtitle-translator", "opensubtitles-scraper"],
    });
    expect(res.changed).toBe(true);
    expect(res.removedRetired).toEqual(["ai-subtitle-translator", "opensubtitles-scraper"]);
    expect(res.state.services_enabled).toEqual(["bazarr", "flaresolverr"]);
  });

  test("adds bazarr-docker-proxy when bazarr_managed_containers is true and bazarr is enabled", () => {
    const res = reconcileServices({
      ...BASE_STATE,
      bazarr_managed_containers: true,
    });
    expect(res.changed).toBe(true);
    expect(res.addedSidecars).toEqual(["bazarr-docker-proxy"]);
    expect(res.state.services_enabled).toContain("bazarr-docker-proxy");
  });

  test("removes bazarr-docker-proxy when bazarr_managed_containers is false (OCI revocation)", () => {
    const res = reconcileServices({
      ...BASE_STATE,
      services_enabled: ["bazarr", "flaresolverr", "bazarr-docker-proxy"],
      bazarr_managed_containers: false,
    });
    expect(res.changed).toBe(true);
    expect(res.removedSidecars).toEqual(["bazarr-docker-proxy"]);
    expect(res.state.services_enabled).not.toContain("bazarr-docker-proxy");
  });

  test("clears bazarr_managed_containers and drops proxy when bazarr is not enabled", () => {
    const res = reconcileServices({
      ...BASE_STATE,
      services_enabled: ["sonarr", "bazarr-docker-proxy"],
      bazarr_managed_containers: true,
    });
    expect(res.changed).toBe(true);
    expect(res.state.bazarr_managed_containers).toBe(false);
    expect(res.state.services_enabled).not.toContain("bazarr-docker-proxy");
  });

  test("is idempotent when state is already reconciled", () => {
    const res = reconcileServices(BASE_STATE);
    expect(res.changed).toBe(false);
    expect(res.state).toBe(BASE_STATE);
  });
});
