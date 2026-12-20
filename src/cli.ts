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
  classifyFreshPartialPurge,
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
  // or bypass installDir validation. Explicit relative CLI args like "../stack"
  // are allowed prior to path.resolve() and then checked as canonical absolute paths.
  const rawErr = validateInstallDirPath(raw, { allowDotDot: true });
  if (rawErr) {
    console.error(`\nError: ${rawErr}\n`);
    process.exit(1);
  }
  const resolved = resolve(raw);
  const resolvedErr = validateInstallDirPath(resolved, { requireAbsolute: true });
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
    const nonInteractive = Boolean(program.opts().nonInteractive);
    const flagError = validateInstallFlags(opts);
    if (flagError) {
      console.error(`\n${flagError}\n`);
      process.exit(1);
    }
    if (nonInteractive && opts.fresh) {
      console.error(
        "\nError: --fresh requires the interactive wizard and cannot be combined with --non-interactive.\n",
      );
      process.exit(1);
    }
    if (nonInteractive && !opts.resume) {
      console.error(
        "\nError: --non-interactive install requires --resume (use 'arrstack install --resume --yes' or 'arrstack --non-interactive install --resume').\n",
      );
      process.exit(1);
    }

    const installDir = resolveValidatedInstallDir(opts.installDir);
    if (opts.fresh) {
      try {
        const purgeResult = await resetInstallDirForFresh(installDir);
        const disposition = classifyFreshPartialPurge(purgeResult, installDir);
        if (disposition.action === "warn_caddy_only") {
          console.warn(
            `\nWarning: Root-owned Caddy autosave files remained under ${disposition.caddyDir} (Caddy rewrites autosave.json on startup). ` +
              `To remove them manually first: sudo rm -rf --one-file-system -- ${shellQuote(disposition.caddyDir)}\n`,
          );
        } else if (disposition.action === "abort") {
          console.error(`\nError: ${disposition.message}\n`);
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

    if (opts.yes || (nonInteractive && opts.resume)) {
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
      const installDirErr = validateInstallDirPath(result.data.install_dir, {
        requireAbsolute: true,
      });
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
  if (program.opts().nonInteractive) {
    console.error(
      "\nError: Default 'arrstack' command launches the interactive wizard; pass 'arrstack install --resume --yes' or omit --non-interactive.\n",
    );
    process.exit(1);
  }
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
