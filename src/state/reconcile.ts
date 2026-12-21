import type { State } from "./schema.js";

// Services that have been retired from arrstack because Bazarr+ 2.8+ now
// ships their functionality natively (in-process translation and Subtitle Hub).
export const RETIRED_SERVICE_IDS = new Set([
  "ai-subtitle-translator",
  "opensubtitles-scraper",
]);

export interface ReconcileResult {
  state: State;
  changed: boolean;
  removedRetired: string[];
  addedSidecars: string[];
  removedSidecars: string[];
}

// Single source of truth for reconciling services_enabled against feature flags
// and retired services across install, resume, and update.
export function reconcileServices(state: State): ReconcileResult {
  const removedRetired: string[] = [];
  const addedSidecars: string[] = [];
  const removedSidecars: string[] = [];

  const enabledIds: string[] = [];
  const seen = new Set<string>();
  for (const id of state.services_enabled) {
    if (RETIRED_SERVICE_IDS.has(id)) {
      removedRetired.push(id);
      continue;
    }
    if (!seen.has(id)) {
      seen.add(id);
      enabledIds.push(id);
    }
  }

  // VPN reboot self-heal sidecar (deunhealth).
  const wantDeunhealth = state.vpn.enabled && seen.has("qbittorrent");
  if (wantDeunhealth && !seen.has("deunhealth")) {
    enabledIds.push("deunhealth");
    seen.add("deunhealth");
    addedSidecars.push("deunhealth");
  } else if (!wantDeunhealth && seen.has("deunhealth")) {
    const idx = enabledIds.indexOf("deunhealth");
    if (idx >= 0) enabledIds.splice(idx, 1);
    seen.delete("deunhealth");
    removedSidecars.push("deunhealth");
  }

  // Opt-in Bazarr+ Docker OCI socket proxy.
  const wantBazarrProxy = Boolean(state.bazarr_managed_containers) && seen.has("bazarr");
  if (wantBazarrProxy && !seen.has("bazarr-docker-proxy")) {
    enabledIds.push("bazarr-docker-proxy");
    seen.add("bazarr-docker-proxy");
    addedSidecars.push("bazarr-docker-proxy");
  } else if (!wantBazarrProxy && seen.has("bazarr-docker-proxy")) {
    const idx = enabledIds.indexOf("bazarr-docker-proxy");
    if (idx >= 0) enabledIds.splice(idx, 1);
    seen.delete("bazarr-docker-proxy");
    removedSidecars.push("bazarr-docker-proxy");
  }

  const normalizedFlag = wantBazarrProxy;
  const flagChanged =
    state.bazarr_managed_containers !== undefined &&
    state.bazarr_managed_containers !== normalizedFlag;
  const changed =
    removedRetired.length > 0 ||
    addedSidecars.length > 0 ||
    removedSidecars.length > 0 ||
    flagChanged ||
    enabledIds.length !== state.services_enabled.length;

  const nextState: State = changed
    ? {
        ...state,
        services_enabled: enabledIds,
        ...(state.bazarr_managed_containers !== undefined || normalizedFlag
          ? { bazarr_managed_containers: normalizedFlag }
          : {}),
      }
    : state;

  return {
    state: nextState,
    changed,
    removedRetired,
    addedSidecars,
    removedSidecars,
  };
}
