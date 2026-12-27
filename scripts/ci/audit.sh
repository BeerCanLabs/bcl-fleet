#!/usr/bin/env bash
# Dependency audit: npm audit on every committed lockfile. A high or critical advisory fails the build.
# The Python skills use only the standard library, so there is nothing to audit for them.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
status=0
while IFS= read -r lock; do
  dir="$(dirname "$lock")"
  echo "audit: $dir"
  npm audit --prefix "$dir" --package-lock-only --audit-level=high || status=1
done < <(git ls-files -- '*package-lock.json')
exit $status
