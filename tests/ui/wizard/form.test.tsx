/** @jsxImportSource react */
import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import React from "react";
import { Text } from "ink";
import { render } from "ink-testing-library";
import { Form } from "../../../src/ui/wizard/Form.js";
import { useWizardState } from "../../../src/ui/wizard/useWizardState.js";
import { readAdminCredentials, writeAdminCredentials } from "../../../src/state/store.js";

describe("Form", () => {
  test("Form renders all section headers", () => {
    const { lastFrame } = render(<Form isReconfigure={false} onSubmit={() => {}} />);
    const frame = lastFrame()!;
    expect(frame).toContain("STORAGE");
    expect(frame).toContain("ADMIN");
    expect(frame).toContain("SERVICES");
    expect(frame).toContain("REMOTE");
    expect(frame).toContain("SYSTEM");
    expect(frame).toContain("Install");
  });

  test("Form renders with reconfigure label", () => {
    const { lastFrame } = render(<Form isReconfigure={true} onSubmit={() => {}} />);
    expect(lastFrame()!).toContain("Apply changes");
  });

  test("interactive Form prefills username from admin.txt when state.json lagged behind a rename, and preserves legacy spaces in username", () => {
    const dir = mkdtempSync(join(tmpdir(), "arrstack-wizard-creds-"));
    try {
      writeAdminCredentials(dir, "bob", "NewPass123!");
      const { lastFrame, unmount } = render(
        <Form
          isReconfigure={true}
          installDir={dir}
          initial={{ admin: { username: "alice" }, install_dir: dir }}
          onSubmit={() => {}}
        />,
      );
      const frame = lastFrame()!;
      expect(frame).toContain("bob");
      expect(frame).not.toContain("alice");
      unmount();

      // Hand-edited admin.txt with trailing space reconciles back to state.json username in useWizardState.
      writeAdminCredentials(dir, "alice ", "NewPass123!");
      let capturedUsername = "";
      function Probe() {
        const ws = useWizardState({ admin: { username: "alice" }, install_dir: dir }, dir);
        capturedUsername = ws.adminUsername;
        return <Text>{ws.adminUsername}</Text>;
      }
      const reconciled = render(<Probe />);
      expect(capturedUsername).toBe("alice");
      reconciled.unmount();

      // Legacy username with leading/trailing spaces survives readAdminCredentials verbatim.
      writeAdminCredentials(dir, "  legacy user  ", "  spaced pass  ");
      expect(readAdminCredentials(dir)).toEqual({
        username: "  legacy user  ",
        password: "  spaced pass  ",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
