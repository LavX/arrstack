import { writeSync } from "node:fs";
import { dirname } from "node:path";
import { openRegularFileWriteNoFollow } from "./fs.js";

export interface Logger {
  info(step: string, msg: string): void;
  error(step: string, msg: string): void;
  warn(step: string, msg: string): void;
}

export function createLogger(
  filePath: string,
  opts: { rootDir?: string; uid?: number; gid?: number } = {},
): Logger {
  // Open via pinned parent FD with O_NOFOLLOW | O_NONBLOCK and verify regular
  // file status BEFORE truncating so symlinks, hard links, and FIFOs are never touched.
  const rootDir = opts.rootDir ?? dirname(filePath);
  const fd = openRegularFileWriteNoFollow(rootDir, filePath, {
    truncate: true,
    mode: 0o600,
    uid: opts.uid,
    gid: opts.gid,
  });

  function write(level: string, step: string, msg: string): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), level, step, msg }) + "\n";
    writeSync(fd, line);
  }

  return {
    info(step, msg) {
      write("info", step, msg);
    },
    error(step, msg) {
      write("error", step, msg);
      process.stderr.write(`[error] ${step}: ${msg}\n`);
    },
    warn(step, msg) {
      write("warn", step, msg);
    },
  };
}
