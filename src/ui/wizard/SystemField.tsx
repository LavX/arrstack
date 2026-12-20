/** @jsxImportSource react */
import React from "react";
import { Box, Text } from "ink";
import { SectionBox } from "../shared/SectionBox.js";
import { TextInput } from "../shared/TextInput.js";
import { colors } from "../shared/theme.js";

interface SystemFieldProps {
  timezone: string;
  puid: number;
  pgid: number;
  subtitleLanguages: string; // comma-separated ISO 639-1 codes, e.g. "en, hu"
  bazarrEnabled?: boolean;
  bazarrManagedContainers?: boolean;
  onTimezoneChange: (val: string) => void;
  onPuidChange: (val: string) => void;
  onSubtitleLanguagesChange: (val: string) => void;
  onBazarrManagedContainersChange?: (val: boolean) => void;
  isFocused: boolean;
  focusedField: number; // 0=tz, 1=uid/gid, 2=subs langs, 3=bazarr Docker OCI
}

export function SystemField({
  timezone,
  puid,
  pgid,
  subtitleLanguages,
  bazarrEnabled = true,
  bazarrManagedContainers = false,
  onTimezoneChange,
  onPuidChange,
  onSubtitleLanguagesChange,
  isFocused,
  focusedField,
}: SystemFieldProps) {
  const puidPgid = `${puid}/${pgid}`;
  const mark = !bazarrEnabled ? "-" : bazarrManagedContainers ? "x" : " ";

  return (
    <SectionBox title="SYSTEM" isFocused={isFocused}>
      <Box>
        <TextInput
          label="Timezone"
          value={timezone}
          onChange={onTimezoneChange}
          isFocused={focusedField === 0}
        />
      </Box>
      <Box>
        <TextInput
          label="UID/GID"
          value={puidPgid}
          onChange={onPuidChange}
          isFocused={focusedField === 1}
        />
      </Box>
      <Box>
        <TextInput
          label="Subtitle langs"
          value={subtitleLanguages}
          onChange={onSubtitleLanguagesChange}
          hint="comma-separated ISO codes (e.g. en,hu)"
          isFocused={focusedField === 2}
        />
      </Box>
      <Box>
        <Text
          color={!bazarrEnabled ? colors.muted : focusedField === 3 ? colors.accent : undefined}
          dimColor={!bazarrEnabled}
        >
          [{mark}] Bazarr+ Docker OCI plugins
        </Text>
        <Text color={colors.muted}>
          {bazarrEnabled
            ? "  (AI Harness, Whisper GPU via socket proxy; space toggles)"
            : "  (select Bazarr+ above to enable)"}
        </Text>
      </Box>
      <Text color={colors.muted}>
        {"  "}
        {!bazarrEnabled
          ? "unavailable while Bazarr+ is unchecked"
          : bazarrManagedContainers
            ? "enabled: socket proxy on internal network (reachable by Bazarr+ plugins; host root-equivalent API)"
            : "off by default: keeps Bazarr+ isolated from the Docker daemon"}
      </Text>
    </SectionBox>
  );
}
