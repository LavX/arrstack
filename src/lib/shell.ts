const SAFE_SHELL_ARG_RE = /^[A-Za-z0-9_./:@%+=,-]+$/;

/**
 * Quote a single POSIX shell argument when it contains whitespace or shell
 * metacharacters, leaving simple path/flag tokens unquoted for readability.
 */
export function shellQuote(arg: string): string {
  if (arg.length > 0 && SAFE_SHELL_ARG_RE.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}
