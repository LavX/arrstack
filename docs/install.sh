#!/usr/bin/env bash
main() {
set -Eeuo pipefail
trap 'printf "\nAborted.\n" >&2; exit 130' INT
trap 'rm -rf "${_TMPDIR:-}" 2>/dev/null' EXIT

REPO="LavX/arrstack"
# Do not name this VERSION: /etc/os-release (sourced below) defines its own
# VERSION (e.g. Fedora "43 (KDE Plasma Desktop Edition)") that would overwrite
# ours, making DL_BASE include literal spaces and parens and trip
# "curl: (3) URL rejected: Malformed input to a URL function".
REQUESTED_VERSION="${ARRSTACK_VERSION:-latest}"

ARCH=$(uname -m)
case "$ARCH" in
  x86_64|amd64)       BINARY="arrstack-linux-x64" ;;
  aarch64|arm64)      BINARY="arrstack-linux-arm64" ;;
  armv7l|armv6l|i*86) printf "32-bit architectures are not supported: %s\n" "$ARCH" >&2; exit 1 ;;
  *) printf "Unsupported architecture: %s\n" "$ARCH" >&2; exit 1 ;;
esac

if [[ -f /etc/os-release ]]; then
  . /etc/os-release
  case "${ID:-}" in
    alpine) printf "Alpine Linux is not supported.\n" >&2; exit 1 ;;
  esac
fi

_TMPDIR=$(mktemp -d)
printf "Downloading arrstack...\n"

if [[ "$REQUESTED_VERSION" == "latest" ]]; then
  DL_BASE="https://github.com/$REPO/releases/latest/download"
else
  DL_BASE="https://github.com/$REPO/releases/download/$REQUESTED_VERSION"
fi

# Download the binary under its release filename so the checksum file
# (which lists entries as "<hash>  arrstack-linux-x64") matches what
# sha256sum -c finds on disk.
curl -fsSL "$DL_BASE/$BINARY" -o "$_TMPDIR/$BINARY"
curl -fsSL "$DL_BASE/checksums.txt" -o "$_TMPDIR/checksums.txt"

(cd "$_TMPDIR" && grep "$BINARY" checksums.txt | sha256sum -c --quiet) || {
  printf "Checksum verification failed.\n" >&2; exit 1
}
printf "Verified.\n"

chmod +x "$_TMPDIR/$BINARY"

if [[ -d "$HOME/.local/bin" ]] && echo "$PATH" | grep -q "$HOME/.local/bin"; then
  cp "$_TMPDIR/$BINARY" "$HOME/.local/bin/arrstack"
  printf "Installed to %s/.local/bin/arrstack\n" "$HOME"
else
  sudo cp "$_TMPDIR/$BINARY" "/usr/local/bin/arrstack"
  printf "Installed to /usr/local/bin/arrstack\n"
fi

# Non-interactive invocations (e.g. `--version`, `--help`, `--yes`,
# `--non-interactive`, or non-interactive subcommands `validate-state`,
# `show-password`, `doctor` as the first positional command) execute directly
# without touching /dev/tty so headless bootstrap works reliably. Interactive
# invocations re-attach stdin to /dev/tty only when /dev/tty can actually be
# opened (avoiding `[ -r /dev/tty ]` false positives in headless environments).
_NON_INTERACTIVE=0
_SUBCMD=""
_SKIP_NEXT=0
for _arg in "$@"; do
  if [[ "$_SKIP_NEXT" -eq 1 ]]; then
    _SKIP_NEXT=0
    continue
  fi
  case "$_arg" in
    -V|--version|-h|--help|--yes|--non-interactive)
      _NON_INTERACTIVE=1
      break
      ;;
    --install-dir)
      _SKIP_NEXT=1
      ;;
    -*)
      ;;
    *)
      if [[ -z "$_SUBCMD" ]]; then
        _SUBCMD="$_arg"
      fi
      ;;
  esac
done
case "$_SUBCMD" in
  validate-state|show-password|doctor)
    _NON_INTERACTIVE=1
    ;;
esac

if [[ "$_NON_INTERACTIVE" -eq 1 ]]; then
  exec arrstack "$@"
elif (exec </dev/tty) 2>/dev/null; then
  exec arrstack "$@" </dev/tty
elif [[ $# -gt 0 ]]; then
  exec arrstack "$@"
fi
printf "Installed. Run 'arrstack' to launch the wizard.\n"
}
main "$@"
