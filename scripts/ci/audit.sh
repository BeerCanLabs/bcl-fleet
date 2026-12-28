#!/usr/bin/env bash
# Dependency audit: npm audit on every committed lockfile. A high or critical advisory fails the build.
# The Python skills use only the standard library, so there is nothing to audit for them.
# It also runs the code, template and image scans (scan.sh), at the same time.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
status=0
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
# The cache outlives a build, and flaw data has no checksum of ours: a build of main fetches its own.
if [ "${CODEBUILD_WEBHOOK_EVENT:-}" = PUSH ] && [ -n "${CI_TOOLS_DIR:-}" ]; then rm -rf "$CI_TOOLS_DIR/trivy"; fi
bash scripts/ci/scan.sh all >"$log" 2>&1 &
scan=$!
while IFS= read -r lock; do
  dir="$(dirname "$lock")"
  echo "audit: $dir"
  npm audit --prefix "$dir" --package-lock-only --audit-level=high || status=1
done < <(git ls-files -- '*package-lock.json')
wait "$scan" || status=1
cat "$log"
exit $status
