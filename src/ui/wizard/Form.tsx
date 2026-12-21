/** @jsxImportSource react */
import React, { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import { ADMIN_USERNAME_RE, type State } from "../../state/schema.js";
import { isDynaconfConverterDirective } from "../../renderer/bazarr-config.js";
import { HEADER, colors } from "../shared/theme.js";
import { useWizardState } from "./useWizardState.js";
import { StorageField } from "./StorageField.js";
import { AdminField } from "./AdminField.js";
import { GpuField } from "./GpuField.js";
import { ServicesField } from "./ServicesField.js";
import { RemoteAccessField } from "./RemoteAccessField.js";
import { LocalDnsField } from "./LocalDnsField.js";
import { SystemField } from "./SystemField.js";
import { VpnField } from "./VpnField.js";
import { StatusStrip } from "./StatusStrip.js";
import { generatePassword } from "../../lib/random.js";

export interface FormProps {
  initial?: Partial<State> | null;
  installDir?: string;
  isReconfigure: boolean;
  onSubmit: (state: State, adminPassword: string) => void;
  onCancel?: () => void;
}

// Section indices
const SEC_STORAGE = 0;    // 2 fields: storageRoot, extraPaths
const SEC_ADMIN = 1;      // 2 fields: username, password
const SEC_GPU = 2;        // 1 field (radio): gpu vendor
const SEC_SERVICES = 3;   // n fields (checkbox grid): services
const SEC_REMOTE = 4;     // 3 fields: mode radio, domain, token
const SEC_LOCALDNS = 5;   // 1 field when disabled; 3 when enabled:
                          //   0 = hostnames toggle
                          //   1 = install dnsmasq sub-toggle
                          //   2 = tld
const SEC_SYSTEM = 6;     // 4 fields: timezone, puid/pgid, subtitle langs, Bazarr+ Docker OCI
const SEC_VPN = 7;        // 1 field when none; 5 when gluetun; 8 when gluetun+custom
                          //   0 = mode radio (none | gluetun)
                          //   1 = provider radio (mullvad | protonvpn | custom)
                          //   2 = WG private key
                          //   3 = WG addresses
                          //   4 = countries (optional)
                          //   5 = custom endpoint IP
                          //   6 = custom endpoint port
                          //   7 = custom server public key
const SEC_FOOTER = 8;     // 2 items: Install, Cancel

// Field counts per section
function sectionFieldCount(
  section: number,
  servicesCount: number,
  remoteMode: string,
  localDnsEnabled: boolean,
  vpnMode: string,
  vpnProvider: string,
): number {
  switch (section) {
    case SEC_STORAGE:  return 2;
    case SEC_ADMIN:    return 2;
    case SEC_GPU:      return 1;
    case SEC_SERVICES: return servicesCount;
    case SEC_REMOTE:
      // mode radio + domain + token (only if duckdns/cloudflare)
      return remoteMode !== "none" ? 3 : 1;
    case SEC_LOCALDNS: return localDnsEnabled ? 3 : 1;
    case SEC_SYSTEM:   return 4;
    case SEC_VPN:
      if (vpnMode !== "gluetun") return 1;
      return vpnProvider === "custom" ? 8 : 5;
    case SEC_FOOTER:   return 2; // Install, Cancel
    default:           return 1;
  }
}

const SECTION_COUNT = 9;

export function Form({ initial, installDir, isReconfigure, onSubmit, onCancel }: FormProps) {
  const ws = useWizardState(initial ?? undefined, installDir);

  const [activeSectionIndex, setActiveSectionIndex] = useState(0);
  const [activeFieldIndex, setActiveFieldIndex] = useState(0);
  const [validationError, setValidationError] = useState<string | null>(null);
  useEffect(() => {
    setValidationError(null);
  }, [ws.adminUsername]);

  function maxField(section: number) {
    return (
      sectionFieldCount(
        section,
        ws.services.length,
        ws.remoteMode,
        ws.localDnsEnabled,
        ws.vpnMode,
        ws.vpnProvider,
      ) - 1
    );
  }

  function advance() {
    const max = maxField(activeSectionIndex);
    if (activeFieldIndex < max) {
      setActiveFieldIndex((f) => f + 1);
    } else {
      const nextSection = (activeSectionIndex + 1) % SECTION_COUNT;
      setActiveSectionIndex(nextSection);
      setActiveFieldIndex(0);
    }
  }

  function retreat() {
    if (activeFieldIndex > 0) {
      setActiveFieldIndex((f) => f - 1);
    } else {
      const prevSection = (activeSectionIndex - 1 + SECTION_COUNT) % SECTION_COUNT;
      setActiveSectionIndex(prevSection);
      setActiveFieldIndex(maxField(prevSection));
    }
  }

  useInput((input, key) => {
    // Up/Down arrows are the primary navigation (Tab/Shift-Tab also work as aliases)
    if (key.downArrow || (key.tab && !key.shift)) {
      // In radio sections Left/Right handles cycling, so Up/Down always navigates
      if (key.downArrow) {
        // Services section: Up/Down moves between rows; exit to next section at bottom
        if (activeSectionIndex === SEC_SERVICES) {
          const cols = 3;
          const newIdx = activeFieldIndex + cols;
          if (newIdx >= ws.services.length) {
            // At bottom of grid, move to next section
            setActiveSectionIndex(SEC_REMOTE);
            setActiveFieldIndex(0);
          } else {
            setActiveFieldIndex(newIdx);
          }
          return;
        }
        advance();
        return;
      }
      // Tab (not shift): advance
      advance();
      return;
    }

    if (key.upArrow || (key.tab && key.shift)) {
      if (key.upArrow) {
        // Services section: Up/Down moves between rows; exit to prev section at top
        if (activeSectionIndex === SEC_SERVICES) {
          const cols = 3;
          const newIdx = activeFieldIndex - cols;
          if (newIdx < 0) {
            // At top of grid, move to previous section
            setActiveSectionIndex(SEC_GPU);
            setActiveFieldIndex(0);
          } else {
            setActiveFieldIndex(newIdx);
          }
          return;
        }
        retreat();
        return;
      }
      // Shift-Tab: retreat
      retreat();
      return;
    }

    // Left/Right: cycle radio options OR move between service columns
    if (key.leftArrow || key.rightArrow) {
      const isForward = key.rightArrow;
      if (activeSectionIndex === SEC_GPU) {
        const gpuOptions = ["none", ...ws.detectedGpus.map(g => g.vendor)].filter(
          (v, i, a) => a.indexOf(v) === i
        );
        const idx = gpuOptions.indexOf(ws.gpuVendor);
        const next = isForward
          ? (idx + 1) % gpuOptions.length
          : (idx - 1 + gpuOptions.length) % gpuOptions.length;
        ws.setGpuVendor(gpuOptions[next] as "none" | "intel" | "amd" | "nvidia");
        return;
      }
      if (activeSectionIndex === SEC_REMOTE && activeFieldIndex === 0) {
        const modes = ["none", "duckdns", "cloudflare"] as const;
        const idx = modes.indexOf(ws.remoteMode as (typeof modes)[number]);
        const next = isForward
          ? (idx + 1) % modes.length
          : (idx - 1 + modes.length) % modes.length;
        ws.setRemoteMode(modes[next]);
        return;
      }
      if (activeSectionIndex === SEC_VPN && activeFieldIndex === 0) {
        const vpns = ["none", "gluetun"] as const;
        const idx = vpns.indexOf(ws.vpnMode as (typeof vpns)[number]);
        const next = isForward
          ? (idx + 1) % vpns.length
          : (idx - 1 + vpns.length) % vpns.length;
        ws.setVpnMode(vpns[next]);
        return;
      }
      if (activeSectionIndex === SEC_VPN && activeFieldIndex === 1 && ws.vpnMode === "gluetun") {
        const providers = ["mullvad", "protonvpn", "nordvpn", "custom"] as const;
        const idx = providers.indexOf(ws.vpnProvider as (typeof providers)[number]);
        const next = isForward
          ? (idx + 1) % providers.length
          : (idx - 1 + providers.length) % providers.length;
        ws.setVpnProvider(providers[next]);
        return;
      }
      // Left/Right in services section: move between columns
      if (activeSectionIndex === SEC_SERVICES) {
        const newIdx = isForward
          ? Math.min(activeFieldIndex + 1, ws.services.length - 1)
          : Math.max(activeFieldIndex - 1, 0);
        setActiveFieldIndex(newIdx);
        return;
      }
      // Left/Right in footer: switch between Install and Cancel
      if (activeSectionIndex === SEC_FOOTER) {
        setActiveFieldIndex(isForward ? 1 : 0);
        return;
      }
    }

    // Enter on buttons
    if (key.return) {
      if (activeSectionIndex === SEC_FOOTER && activeFieldIndex === 0) {
        const nextState = ws.toState();
        // Allow an existing legacy username unchanged on reconfigure (unless it
        // starts with a Dynaconf conversion directive when Bazarr+ is enabled),
        // while validating newly entered usernames against ADMIN_USERNAME_RE.
        if (
          nextState.admin.username !== initial?.admin?.username &&
          !ADMIN_USERNAME_RE.test(nextState.admin.username)
        ) {
          setValidationError(
            "Admin username must be 1-64 characters using letters, digits, ., _, @, or -, and cannot start with @",
          );
          return;
        }
        if (
          nextState.services_enabled.includes("bazarr") &&
          isDynaconfConverterDirective(nextState.admin.username)
        ) {
          setValidationError(
            "Admin username cannot start with a Dynaconf directive (@int, @none, @str, @format, etc.) when Bazarr+ is enabled",
          );
          return;
        }
        setValidationError(null);
        onSubmit(nextState, ws.adminPassword);
        return;
      }
      if (activeSectionIndex === SEC_FOOTER && activeFieldIndex === 1) {
        onCancel?.();
        return;
      }
      advance();
      return;
    }

    // Escape = cancel
    if (key.escape) {
      onCancel?.();
      return;
    }

    // Space = toggle/cycle for services, local DNS, and all radio fields
    if (input === " ") {
      // Services toggle
      if (activeSectionIndex === SEC_SERVICES) {
        const svc = ws.services[activeFieldIndex];
        if (svc) ws.toggleService(svc.id);
        return;
      }
      // Local DNS toggle — main checkbox or dnsmasq sub-checkbox
      if (activeSectionIndex === SEC_LOCALDNS && activeFieldIndex === 0) {
        ws.setLocalDnsEnabled(!ws.localDnsEnabled);
        return;
      }
      if (activeSectionIndex === SEC_LOCALDNS && activeFieldIndex === 1 && ws.localDnsEnabled) {
        ws.setLocalDnsInstallDnsmasq(!ws.localDnsInstallDnsmasq);
        return;
      }
      // Bazarr+ Docker OCI managed containers toggle (only active when Bazarr+ is selected)
      if (activeSectionIndex === SEC_SYSTEM && activeFieldIndex === 3) {
        const bazarrChecked = ws.services.some((s) => s.id === "bazarr" && s.checked);
        if (bazarrChecked) {
          ws.setBazarrManagedContainers(!ws.bazarrManagedContainers);
        }
        return;
      }
      // GPU radio: cycle to next
      if (activeSectionIndex === SEC_GPU) {
        const gpuOptions = ["none", ...ws.detectedGpus.map(g => g.vendor)].filter(
          (v, i, a) => a.indexOf(v) === i
        );
        const idx = gpuOptions.indexOf(ws.gpuVendor);
        ws.setGpuVendor(gpuOptions[(idx + 1) % gpuOptions.length] as "none" | "intel" | "amd" | "nvidia");
        return;
      }
      // Remote mode radio: cycle to next
      if (activeSectionIndex === SEC_REMOTE && activeFieldIndex === 0) {
        const modes = ["none", "duckdns", "cloudflare"] as const;
        const idx = modes.indexOf(ws.remoteMode as (typeof modes)[number]);
        ws.setRemoteMode(modes[(idx + 1) % modes.length]);
        return;
      }
      // VPN mode radio: cycle to next
      if (activeSectionIndex === SEC_VPN && activeFieldIndex === 0) {
        const vpns = ["none", "gluetun"] as const;
        const idx = vpns.indexOf(ws.vpnMode as (typeof vpns)[number]);
        ws.setVpnMode(vpns[(idx + 1) % vpns.length]);
        return;
      }
      // VPN provider radio: cycle to next (only visible when mode=gluetun)
      if (activeSectionIndex === SEC_VPN && activeFieldIndex === 1 && ws.vpnMode === "gluetun") {
        const providers = ["mullvad", "protonvpn", "nordvpn", "custom"] as const;
        const idx = providers.indexOf(ws.vpnProvider as (typeof providers)[number]);
        ws.setVpnProvider(providers[(idx + 1) % providers.length]);
        return;
      }
      return;
    }

    // "a" = select all services, "n" = select none
    if (activeSectionIndex === SEC_SERVICES) {
      if (input === "a") {
        ws.setServices((prev) => prev.map((s) => ({ ...s, checked: true })));
        return;
      }
      if (input === "n") {
        ws.setServices((prev) => prev.map((s) => ({ ...s, checked: false })));
        return;
      }
    }

    // Ctrl+R regenerates the password, but only when the password field
    // itself is focused — PasswordInput handles that locally. No handler
    // here so bare "r" never leaks into unrelated fields.
  });

  // Derive focused props per section
  const storageFocusedField = activeSectionIndex === SEC_STORAGE ? activeFieldIndex : -1;
  const adminFocusedField = activeSectionIndex === SEC_ADMIN ? activeFieldIndex : -1;
  const gpuIsFocused = activeSectionIndex === SEC_GPU;
  const gpuFocusedIndex = gpuIsFocused ? activeFieldIndex : -1;
  const servicesIsFocused = activeSectionIndex === SEC_SERVICES;
  const servicesFocusedIndex = servicesIsFocused ? activeFieldIndex : -1;
  const remoteFocusedField = activeSectionIndex === SEC_REMOTE ? activeFieldIndex : -1;
  const localDnsFocusedField = activeSectionIndex === SEC_LOCALDNS ? activeFieldIndex : -1;
  const systemFocusedField = activeSectionIndex === SEC_SYSTEM ? activeFieldIndex : -1;
  const vpnFocusedField = activeSectionIndex === SEC_VPN ? activeFieldIndex : -1;

  const installLabel = isReconfigure ? "Apply changes" : "Install";
  const installFocused = activeSectionIndex === SEC_FOOTER && activeFieldIndex === 0;
  const cancelFocused = activeSectionIndex === SEC_FOOTER && activeFieldIndex === 1;

  return (
    <Box flexDirection="column">
      {/* Header bar */}
      <Box justifyContent="space-between">
        <Text bold color="cyan">{HEADER}</Text>
        {ws.hostname && (
          <Text color={colors.muted}>{ws.hostname}</Text>
        )}
      </Box>
      <Text color={colors.muted}>{"─".repeat(58)}</Text>

      {/* Sections */}
      <StorageField
        storageRoot={ws.storageRoot}
        extraPaths={ws.extraPaths}
        onStorageRootChange={ws.setStorageRoot}
        onExtraPathsChange={ws.setExtraPaths}
        focusedField={storageFocusedField}
      />

      <AdminField
        username={ws.adminUsername}
        password={ws.adminPassword}
        onUsernameChange={ws.setAdminUsername}
        onPasswordChange={ws.setAdminPassword}
        onRegenerate={() => ws.setAdminPassword(generatePassword())}
        focusedField={adminFocusedField}
      />

      <GpuField
        detectedGpus={ws.detectedGpus}
        selected={ws.gpuVendor}
        onChange={ws.setGpuVendor}
        isFocused={gpuIsFocused}
        focusedIndex={gpuFocusedIndex}
      />

      <ServicesField
        services={ws.services}
        onChange={ws.toggleService}
        isFocused={servicesIsFocused}
        focusedIndex={servicesFocusedIndex}
      />

      <RemoteAccessField
        mode={ws.remoteMode}
        domain={ws.remoteDomain}
        token={ws.remoteToken}
        onDomainChange={ws.setRemoteDomain}
        onTokenChange={ws.setRemoteToken}
        isFocused={activeSectionIndex === SEC_REMOTE}
        focusedField={remoteFocusedField}
      />

      <LocalDnsField
        enabled={ws.localDnsEnabled}
        installDnsmasq={ws.localDnsInstallDnsmasq}
        tld={ws.localDnsTld}
        onEnabledChange={ws.setLocalDnsEnabled}
        onInstallDnsmasqChange={ws.setLocalDnsInstallDnsmasq}
        onTldChange={ws.setLocalDnsTld}
        isFocused={activeSectionIndex === SEC_LOCALDNS}
        focusedField={localDnsFocusedField}
      />

      <SystemField
        timezone={ws.timezone}
        puid={ws.puid}
        pgid={ws.pgid}
        subtitleLanguages={ws.subtitleLanguages}
        bazarrEnabled={ws.services.some((s) => s.id === "bazarr" && s.checked)}
        bazarrManagedContainers={ws.bazarrManagedContainers}
        onTimezoneChange={ws.setTimezone}
        onPuidChange={(v) => {
          const [p, g] = v.split("/").map(Number);
          if (!isNaN(p)) ws.setPuid(p);
          if (!isNaN(g)) ws.setPgid(g);
        }}
        onSubtitleLanguagesChange={ws.setSubtitleLanguages}
        onBazarrManagedContainersChange={ws.setBazarrManagedContainers}
        isFocused={activeSectionIndex === SEC_SYSTEM}
        focusedField={systemFocusedField}
      />

      <VpnField
        mode={ws.vpnMode}
        provider={ws.vpnProvider}
        privateKey={ws.vpnPrivateKey}
        addresses={ws.vpnAddresses}
        countries={ws.vpnCountries}
        endpointIp={ws.vpnEndpointIp}
        endpointPort={ws.vpnEndpointPort}
        serverPublicKey={ws.vpnServerPublicKey}
        onPrivateKeyChange={ws.setVpnPrivateKey}
        onAddressesChange={ws.setVpnAddresses}
        onCountriesChange={ws.setVpnCountries}
        onEndpointIpChange={ws.setVpnEndpointIp}
        onEndpointPortChange={ws.setVpnEndpointPort}
        onServerPublicKeyChange={ws.setVpnServerPublicKey}
        isFocused={activeSectionIndex === SEC_VPN}
        focusedField={vpnFocusedField}
      />

      {/* Status strip */}
      <Box marginTop={0}>
        <StatusStrip
          diskInfo={ws.diskInfo}
          dockerOk={ws.dockerOk}
          portsOk={ws.portsOk}
          isRoot={ws.isRoot}
          gpuName={ws.detectedGpus.find((g) => g.vendor === ws.gpuVendor)?.name}
          caddyHttpPort={ws.caddyHttpPort}
          caddyHttpsPort={ws.caddyHttpsPort}
          portConflicts={ws.portConflicts}
        />
      </Box>

      {/* Separator */}
      <Text color={colors.muted}>{"─".repeat(58)}</Text>

      {validationError && <Text color="red">{validationError}</Text>}

      {/* Footer with actions and keybindings */}
      <Box justifyContent="space-between">
        <Box gap={2}>
          <Text
            bold
            color={installFocused ? "black" : "white"}
            backgroundColor={installFocused ? "green" : undefined}
          >
            {` ${installLabel} `}
          </Text>
          <Text
            color={cancelFocused ? "black" : colors.muted}
            backgroundColor={cancelFocused ? "yellow" : undefined}
          >
            {" Cancel "}
          </Text>
        </Box>
        <Box gap={1}>
          <Text color={colors.muted}>↑↓</Text>
          <Text color={colors.muted} dimColor>navigate</Text>
          <Text color={colors.muted}> ←→</Text>
          <Text color={colors.muted} dimColor>options</Text>
          <Text color={colors.muted}> Space</Text>
          <Text color={colors.muted} dimColor>select</Text>
          <Text color={colors.muted}> Enter</Text>
          <Text color={colors.muted} dimColor>install</Text>
          <Text color={colors.muted}> Esc</Text>
          <Text color={colors.muted} dimColor>quit</Text>
        </Box>
      </Box>
    </Box>
  );
}
