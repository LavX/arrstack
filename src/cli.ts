/** @jsxImportSource react */
import { Command } from "commander";
import { VERSION } from "./version.js";
import { render } from "ink";
import React from "react";
import { App } from "./ui/App.js";
import { readStateOrExplain, adminTxtGuardMessage } from "./state/store.js";
import { StateSchema } from "./state/schema.js";
import { runDoctor } from "./usecase/doctor.js";
import { runUpdate } from "./usecase/update.js";
import { runResume } from "./usecase/resume.js";
import { showPassword } from "./usecase/show-password.js";
import { runUninstall } from "./usecase/uninstall.js";
import { tailLogs } from "./usecase/logs.js";
import {
  findMediaPurgeConflict,
  resetInstallDirForFresh,
  validateAbsoluteMediaPaths,
  validateInstallDirPath,
  validateInstallFlags,
} from "./usecase/cleanup.js";
import { runHosts, revertHosts } from "./usecase/hosts.js";
import { shellQuote } from "./lib/shell.js";
import { isAbsolute, join, resolve } from "node:path";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "node:fs";

// A previous `sudo` install can leave admin.txt root-owned; a later non-sudo
// run then can't read it, would generate a NEW admin password, rewrite
// qBittorrent.conf, and lock the user out of the still-running qbit container.
// Stop early with a fix instead of silently rotating. Applies to every
// entrypoint that launches the wizard against an existing install (both
// `arrstack install` and bare `arrstack`).
function guardAdminTxtReadable(installDir: string): void {
  const msg = adminTxtGuardMessage(installDir);
  if (msg) {
    console.error(`\n${msg}\n`);
    process.exit(1);
  }
}

function resolveValidatedInstallDir(rawArg: string | undefined): string {
  let raw: string;
  if (rawArg === undefined) {
    const home = process.env.HOME;
    if (!home || !isAbsolute(home)) {
      console.error(
        "\nError: HOME environment variable is unset or not an absolute path; pass --install-dir <absolute-path> explicitly.\n",
      );
      process.exit(1);
    }
    raw = join(home, "arrstack");
  } else {
    raw = rawArg;
  }
  // Validate the RAW CLI value BEFORE path.resolve() so empty strings (""),
  // leading/trailing spaces (" stack"), or forbidden path segments that
  // normalization would collapse ("bad:dir/../stack") never silently target CWD
  // or bypass installDir validation.
  const rawErr = validateInstallDirPath(raw);
  if (rawErr) {
    console.error(`\nError: ${rawErr}\n`);
    process.exit(1);
  }
  const resolved = resolve(raw);
  const resolvedErr = validateInstallDirPath(resolved);
  if (resolvedErr) {
    console.error(`\nError: ${resolvedErr}\n`);
    process.exit(1);
  }
  return resolved;
}

const program = new Command();

program
  .name("arrstack")
  .description("Self-hosted arr media stack installer")
  .version(VERSION)
  .option("--verbose", "enable verbose output")
  .option("--non-interactive", "disable interactive prompts");

program
  .command("install")
  .description("Install the arr media stack")
  .option("--fresh", "perform a fresh installation")
  .option("--resume", "resume a previously interrupted installation")
  .option("--yes", "skip the wizard and finish an existing install non-interactively (requires --resume)")
  .option("--install-dir <path>", "installation directory (default: ~/arrstack)")
  .action(async (opts) => {
    const flagError = validateInstallFlags(opts);
    if (flagError) {
      console.error(`\n${flagError}\n`);
      process.exit(1);
    }

    const installDir = resolveValidatedInstallDir(opts.installDir);
    if (opts.fresh) {
      try {
        const purgeResult = await resetInstallDirForFresh(installDir);
        if (purgeResult.partial) {
          const details =
            purgeResult.preserved.length > 0
              ? purgeResult.preserved.join(", ")
              : "one or more previous install files";
          const hint = purgeResult.ownerIdPreserved
            ? "Bazarr+ OCI cleanup was incomplete (oci_owner_id preserved) and/or leftover files could not be removed. Resolve them before re-running 'arrstack install --fresh'."
            : "Leftover unreadable files or mount boundaries prevented a clean purge. Remove or unmount them before re-running 'arrstack install --fresh'.";
          console.error(`\nError: Fresh install aborted after partial purge (${details}). ${hint}\n`);
          process.exit(1);
        }
      } catch (err: any) {
        console.error(`\nError: ${err?.message ?? String(err)}\n`);
        process.exit(1);
      }
    }
    // --fresh purges the dir (removing admin.txt) just above, so only guard a
    // resume/reconfigure over an existing install.
    if (!opts.fresh) guardAdminTxtReadable(installDir);

    if (opts.yes) {
      try {
        const result = await runResume(installDir);
        console.log("\nInstall complete.");
        for (const url of result.urls) {
          console.log(`  ${url.name}: ${url.url}`);
        }
        console.log(`  Admin user: ${result.adminUser} (password in ${join(installDir, "admin.txt")})`);
        console.log(`  Verify: arrstack doctor --install-dir ${shellQuote(installDir)}`);
      } catch (err: any) {
        console.error(`\nInstall failed: ${err.message ?? String(err)}`);
        process.exit(1);
      }
      return;
    }

    let existing: ReturnType<typeof readStateOrExplain> = null;
    if (!opts.fresh) {
      try {
        existing = readStateOrExplain(installDir);
      } catch (err: any) {
        console.error(`\n${err?.message ?? String(err)}\n`);
        process.exit(1);
      }
    }
    const { waitUntilExit } = render(
      React.createElement(App, { existingState: existing, installDir }),
    );
    await waitUntilExit();
  });

program
  .command("doctor")
  .description("Check system requirements and diagnose issues")
  .option("--install-dir <path>", "installation directory (default: ~/arrstack)")
  .action(async (opts) => {
    const installDir = resolveValidatedInstallDir(opts.installDir);
    await runDoctor(installDir).catch((err) => {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    });
  });

program
  .command("update")
  .description("Update the arr media stack to the latest version")
  .option("--install-dir <path>", "installation directory (default: ~/arrstack)")
  .action(async (opts) => {
    const installDir = resolveValidatedInstallDir(opts.installDir);
    await runUpdate(installDir).catch((err) => {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    });
  });

program
  .command("show-password")
  .description("Show service passwords")
  .option("--install-dir <path>", "installation directory (default: ~/arrstack)")
  .action(async (opts) => {
    const installDir = resolveValidatedInstallDir(opts.installDir);
    await showPassword(installDir).catch((err) => {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    });
  });

program
  .command("uninstall")
  .description("Uninstall the arr media stack")
  .option("--install-dir <path>", "installation directory (default: ~/arrstack)")
  .option("--purge", "also remove config files (media data is always preserved)")
  .action(async (opts) => {
    const installDir = resolveValidatedInstallDir(opts.installDir);
    await runUninstall(installDir, opts.purge ?? false).catch((err) => {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    });
  });

program
  .command("hosts")
  .description(
    "Map arrstack hostnames to this host's LAN IP in /etc/hosts (uses sudo). Lets LAN clients reach https://{svc}.{domain} without hairpin-NAT."
  )
  .option("--revert", "remove the arrstack block from /etc/hosts instead of writing it")
  .option("--install-dir <path>", "installation directory (default: ~/arrstack)")
  .action(async (opts) => {
    if (opts.revert) {
      if (opts.installDir !== undefined) {
        resolveValidatedInstallDir(opts.installDir);
      }
      await revertHosts().catch((err) => {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      });
      return;
    }
    const installDir = resolveValidatedInstallDir(opts.installDir);
    await runHosts(installDir).catch((err) => {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    });
  });

program
  .command("logs <service>")
  .description("Show logs for a service")
  .option("--install-dir <path>", "installation directory (default: ~/arrstack)")
  .action(async (service, opts) => {
    const installDir = resolveValidatedInstallDir(opts.installDir);
    await tailLogs(installDir, service).catch((err) => {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    });
  });

program
  .command("validate-state <path>")
  .description("Validate a state.json file (or '-' for stdin) against the installer schema")
  .action(async (targetPath: string) => {
    try {
      let raw: string;
      if (targetPath === "-") {
        raw = await Bun.stdin.text();
      } else {
        const flags =
          fsConstants.O_RDONLY |
          (fsConstants.O_NONBLOCK ?? 0) |
          (fsConstants.O_NOFOLLOW ?? 0);
        const fd = openSync(targetPath, flags);
        try {
          if (!fstatSync(fd).isFile()) {
            throw new Error(`'${targetPath}' is not a regular file`);
          }
          raw = readFileSync(fd, "utf-8");
        } finally {
          closeSync(fd);
        }
      }
      const parsed = JSON.parse(raw);
      const result = StateSchema.safeParse(parsed);
      if (!result.success) {
        const issues = result.error.issues
          .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
          .join("; ");
        console.error(`Invalid state.json: ${issues}`);
        process.exit(1);
      }
      const installDirErr = validateInstallDirPath(result.data.install_dir);
      if (installDirErr) {
        console.error(`Invalid state.json: ${installDirErr}`);
        process.exit(1);
      }
      const mediaPaths = [result.data.storage_root, ...(result.data.extra_paths ?? [])];
      const mediaErr = validateAbsoluteMediaPaths(mediaPaths);
      if (mediaErr) {
        console.error(`Invalid state.json: ${mediaErr}`);
        process.exit(1);
      }
      const conflictErr = findMediaPurgeConflict(result.data.install_dir, mediaPaths);
      if (conflictErr) {
        console.error(`Invalid state.json: ${conflictErr}`);
        process.exit(1);
      }
      console.log("OK");
    } catch (err: any) {
      console.error(`Invalid state.json: ${err?.message ?? String(err)}`);
      process.exit(1);
    }
  });

// If no subcommand provided (just `arrstack`), launch the TUI
program.action(async () => {
  const installDir = resolveValidatedInstallDir(undefined);
  guardAdminTxtReadable(installDir);
  let existing: ReturnType<typeof readStateOrExplain> = null;
  try {
    existing = readStateOrExplain(installDir);
  } catch (err: any) {
    console.error(`\n${err?.message ?? String(err)}\n`);
    process.exit(1);
  }
  const { waitUntilExit } = render(
    React.createElement(App, { existingState: existing, installDir }),
  );
  await waitUntilExit();
});

program.parse(process.argv);
