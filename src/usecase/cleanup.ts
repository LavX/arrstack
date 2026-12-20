import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";

const PURGE_ENTRIES = [
  "state.json",
  "admin.txt",
  "docker-compose.yml",
  ".env",
  "Caddyfile",
  "FIRST-RUN.md",
  "install.log",
  "config",
  "caddy",
] as const;

export interface PurgeOptions {
  /**
   * When Bazarr+ managed OCI cleanup was incomplete (e.g. Docker daemon failed
   * or oci_owner_id was unreadable/malformed), preserve oci_owner_id on disk so
   * owner-scoped orphan cleanup can still be completed later.
   */
  preserveOciOwnerId?: boolean;
}

export async function purgeInstallDir(
  installDir: string,
  opts: PurgeOptions = {},
): Promise<string[]> {
  const ociOwnerPath = join(installDir, "config", "bazarr", "provider_hub", "oci_owner_id");
  let savedOwnerRaw: Buffer | null = null;
  if (opts.preserveOciOwnerId && existsSync(ociOwnerPath)) {
    try {
      savedOwnerRaw = readFileSync(ociOwnerPath);
    } catch {
      savedOwnerRaw = null;
    }
  }

  const removed: string[] = [];
  for (const entry of PURGE_ENTRIES) {
    const target = join(installDir, entry);
    try {
      await rm(target, { recursive: true, force: true });
      removed.push(target);
    } catch {
      // force:true already swallows ENOENT; any other error (e.g. EACCES on a
      // single nested file) should not abort the purge of the remaining entries.
    }
  }

  if (savedOwnerRaw !== null) {
    mkdirSync(dirname(ociOwnerPath), { recursive: true });
    writeFileSync(ociOwnerPath, savedOwnerRaw, { mode: 0o600 });
  }

  return removed;
}
