#!/usr/bin/env bash
# Scan for committed secrets: every commit reachable from HEAD (so the change under review is covered even when a
# later commit removes a value) and the files in the working tree. A finding exits non-zero. Values are redacted.
# Usage: scripts/ci/secret-scan.sh [repository-directory]
# gitleaks is downloaded once into ${CI_TOOLS_DIR:-~/.cache/bcl-fleet-ci} and its checksum is checked on every run.
set -euo pipefail

VERSION=8.30.1
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
target="${1:-$here/../..}"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  platform=linux_x64;    sha=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;;
  Linux-aarch64) platform=linux_arm64;  sha=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 ;;
  Darwin-arm64)  platform=darwin_arm64; sha=b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5 ;;
  Darwin-x86_64) platform=darwin_x64;   sha=dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709 ;;
  *) echo "secret-scan: no pinned gitleaks build for $(uname -s) $(uname -m)" >&2; exit 2 ;;
esac

cache="${CI_TOOLS_DIR:-$HOME/.cache/bcl-fleet-ci}"
archive="$cache/gitleaks_${VERSION}_${platform}.tar.gz"
checksum() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
mkdir -p "$cache"
if [ ! -f "$archive" ] || [ "$(checksum "$archive")" != "$sha" ]; then
  curl -sSfL --retry 3 --max-time 120 -o "$archive.part" \
    "https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/gitleaks_${VERSION}_${platform}.tar.gz"
  if [ "$(checksum "$archive.part")" != "$sha" ]; then
    rm -f "$archive.part"
    echo "secret-scan: the gitleaks download does not match its pinned checksum" >&2
    exit 2
  fi
  mv "$archive.part" "$archive"
fi
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
tar -xzf "$archive" -C "$work" gitleaks

# A shallow clone would hide commits from the history scan.
if [ "$(git -C "$target" rev-parse --is-shallow-repository)" != "false" ]; then
  echo "secret-scan: the clone is shallow; fetch the full history first (git fetch --unshallow)" >&2
  exit 2
fi

# Our config and ignore settings only: a config file, ignore file or inline comment in the scanned tree does not apply.
opts=(--no-banner --redact --verbose --ignore-gitleaks-allow --gitleaks-ignore-path "$work" --config "$here/gitleaks.toml")
status=0
echo "secret-scan: commits reachable from HEAD"
"$work/gitleaks" git "${opts[@]}" --log-opts="--diff-merges=first-parent HEAD" "$target" || status=1
echo "secret-scan: working tree"
"$work/gitleaks" dir "${opts[@]}" "$target" || status=1
exit $status
