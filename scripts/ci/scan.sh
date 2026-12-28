#!/usr/bin/env bash
# Scans for common mistakes. A finding exits 1 with its reason; a scan that could not run exits 2.
#   scripts/ci/scan.sh [code|templates|images|all] [directory]     (default: all, this repository)
# code       static analysis of TypeScript, JavaScript and Python (Opengrep with the Semgrep community rules)
# templates  Dockerfiles, the CI stack, and the AWS and Google Cloud templates Thanos generates (Trivy)
# images     every base image is pinned by digest, and the newest known flaws in the ones that ship (Trivy)
# The tools are downloaded once into ${CI_TOOLS_DIR:-~/.cache/bcl-fleet-ci}; their checksums are checked on every run.
# docs/CODEBUILD_CI.md says what each scan does not cover, and how to accept a finding.
set -euo pipefail

OPENGREP=2.1.0
RULES=bcee624f7732fd29d7fea9a3256a4aa9d3a9bbe3 # github.com/semgrep/semgrep-rules
TRIVY=0.76.2
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
what="${1:-all}"
target="$(cd "${2:-$here/../..}" && pwd)"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    og=linux_x86;     og_sha=d6a68a84c01a3d8ee933f60847decf1b4d0fd7791a26833b32b95922baf28974
    tv=Linux-64bit;   tv_sha=bc0fc726e017b8927a62b2d3531d7a84ee01769daf5c99ed866dced54089fdbf ;;
  Linux-aarch64)
    og=linux_aarch64; og_sha=3abfc87d66f208efd143a1b408d489af934cea7d9968ab1f37dca001f9886092
    tv=Linux-ARM64;   tv_sha=ab9d51f86e6a5fb936f605faff6b593ac51bc378fff4d3e8b9d58358b9c367c3 ;;
  Darwin-arm64)
    og=osx_arm64;     og_sha=0beb60121c3f1702c0aee34c0a7ca02599902f16676f54e4a95f317838f19bdd
    tv=macOS-ARM64;   tv_sha=ae7ea358326960406b703c77b2ac490190797d80b306b5b50c2a27221da0a5b8 ;;
  Darwin-x86_64)
    og=osx_x86;       og_sha=4009b6fa5c45e027835b54837eedf7aa5ea7d778c77a9f98f27cfbc463b2a0da
    tv=macOS-64bit;   tv_sha=e08bb9ea449ecf66c6bfb03cbb8697c503ff33d35fc585c9747e3eaeb7ed4c7b ;;
  *) echo "scan: no pinned tools for $(uname -s) $(uname -m)" >&2; exit 2 ;;
esac

cache="${CI_TOOLS_DIR:-$HOME/.cache/bcl-fleet-ci}"
mkdir -p "$cache"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
checksum() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }

# fetch <file in the cache> <sha256> <url>
fetch() {
  local file="$cache/$1"
  if [ -f "$file" ] && [ "$(checksum "$file")" = "$2" ]; then return; fi
  curl -sSfL --retry 3 --max-time 180 -o "$file.part" "$3" || { echo "scan: could not download $3" >&2; exit 2; }
  if [ "$(checksum "$file.part")" != "$2" ]; then
    rm -f "$file.part"
    echo "scan: $3 does not match its pinned checksum" >&2
    exit 2
  fi
  mv "$file.part" "$file"
}

trivy() {
  fetch "trivy_$TRIVY-$tv.tar.gz" "$tv_sha" "https://github.com/aquasecurity/trivy/releases/download/v$TRIVY/trivy_${TRIVY}_$tv.tar.gz"
  [ -x "$work/trivy" ] || tar -xzf "$cache/trivy_$TRIVY-$tv.tar.gz" -C "$work" trivy
  # Run outside the scanned tree with our own settings only, so a trivy.yaml or .trivyignore in the tree does not apply.
  (cd "$work" && ./trivy "$@")
}

scan_code() {
  echo "scan: code"
  fetch "opengrep_$OPENGREP-$og" "$og_sha" "https://github.com/opengrep/opengrep/releases/download/v$OPENGREP/opengrep_$og"
  install -m 755 "$cache/opengrep_$OPENGREP-$og" "$work/opengrep"
  # The commit id is the checksum of the rules, so they are fetched afresh rather than kept.
  git init -q "$work/rules"
  git -C "$work/rules" fetch -q --depth 1 https://github.com/semgrep/semgrep-rules "$RULES" || { echo "scan: could not download the code rules" >&2; exit 2; }
  git -C "$work/rules" checkout -q FETCH_HEAD
  # The rules know Node's own modules as "fs", not "node:fs", so they read a copy of the code without that prefix.
  mkdir "$work/tree"
  if [ "$(git -C "$target" rev-parse --show-toplevel 2>/dev/null)" = "$target" ]; then
    git -C "$target" ls-files -z --cached --others --exclude-standard | (cd "$target" && while IFS= read -r -d '' f; do if [ -f "$f" ]; then printf '%s\0' "$f"; fi; done) >"$work/files"
    tar -C "$target" --null -T "$work/files" -cf - | tar -C "$work/tree" -xf -
  else
    tar -C "$target" --exclude node_modules --exclude .git -cf - . | tar -C "$work/tree" -xf -
  fi
  find "$work/tree" -type f \( -name '*.ts' -o -name '*.mts' -o -name '*.js' -o -name '*.mjs' \) -exec perl -pi -e "s/((?:from|import|require\\(|import\\()\\s*['\"])node:/\$1/g" {} +
  # Run from $work, so a rule's id is always "rules.<its path>". No ignore file or comment in the scanned tree applies.
  # The report decides, not the exit code: Opengrep can exit 0 with findings even with --error.
  (cd "$work" && ./opengrep scan --quiet --disable-nosem --semgrepignore-filename "$(basename "$work")" --severity ERROR --severity WARNING \
    --config rules/javascript --config rules/typescript --config rules/python --json --output code.json tree >/dev/null) \
    || { echo "scan: the code scan did not finish" >&2; exit 2; }
  node "$here/code-findings.mjs" "$work/code.json" "$here/code-accepted.txt"
}

scan_templates() {
  echo "scan: templates"
  local status=0 dir
  mkdir "$work/generated"
  if [ -d "$target/thanos/templates" ]; then node "$here/render-templates.ts" "$target" "$work/generated" || exit 2; fi
  # --skip-check-update: the checks built into the pinned release, so the answer changes only when the pin does.
  for dir in "$target" "$work/generated"; do
    trivy config --quiet --exit-code 1 --severity HIGH,CRITICAL --skip-check-update --skip-dirs '**/node_modules' \
      --skip-files '**/*.dockerignore' --ignorefile "$here/$([ "$dir" = "$target" ] && echo none || echo generated-templates).trivyignore" "$dir" || status=1
  done
  return "$status"
}

scan_images() {
  echo "scan: images"
  local status=0 file image repo from found
  while IFS= read -r file; do
    # A stage named earlier in the file is not an image to pull.
    while read -r image; do
      if ! [[ "$image" =~ @sha256:[0-9a-f]{64}$ ]]; then
        echo "scan: ${file#"$target"/}: base image $image is not pinned by digest (name:tag@sha256:...)" >&2
        status=1
      fi
    done < <(awk 'toupper($1)=="FROM"{i=2; while($i ~ /^--/) i++; if(!($i in stage)) print $i; if(toupper($(i+1))=="AS") stage[$(i+2)]=1}' "$file")
    image="$(awk 'toupper($1)=="FROM"{i=2; while($i ~ /^--/) i++; print $i}' "$file" | tail -1)"
    [[ "$image" =~ @sha256:[0-9a-f]{64}$ ]] || continue
    echo "scan: ${file#"$target"/}: $image"
    # Docker Hub limits downloads for each address, so its official images are read from a mirror first. The digest is
    # the same everywhere. Only flaws with a fixed package are listed; a critical one fails.
    # The scan's own cache stays in memory: in CI the tests may read the tool cache but not write to it.
    if [[ "$image" == */* ]]; then repo=(""); else repo=(public.ecr.aws/docker/library/ mirror.gcr.io/library/ docker.io/library/); fi
    found=
    for from in "${repo[@]}"; do
      if trivy image --quiet --cache-backend memory --image-src remote --scanners vuln --pkg-types os --ignore-unfixed --severity HIGH,CRITICAL \
        --format json --output "$work/image.json" "$from$image" 2>"$work/image.err"; then found=1; break; fi
    done
    [ -n "$found" ] || { cat "$work/image.err" >&2; echo "scan: no registry gave $image" >&2; exit 2; }
    node "$here/image-flaws.mjs" "$work/image.json" "${file#"$target"/}" || status=1
  done < <(find "$target" -name node_modules -prune -o -name .git -prune -o -type f \( -name Dockerfile -o -name 'Dockerfile.*' -o -name '*.Dockerfile' \) ! -name '*.dockerignore' -print | sort)
  return "$status"
}

export TRIVY_CACHE_DIR="$cache/trivy" TRIVY_DISABLE_VEX_NOTICE=true
case "$what" in
  code|templates|images) "scan_$what" ;;
  all)
    # Each in its own process, so one that fails does not hide the others.
    status=0
    for each in code templates images; do bash "${BASH_SOURCE[0]}" "$each" "$target" || status=$?; done
    exit "$status" ;;
  *) echo "usage: scan.sh [code|templates|images|all] [directory]" >&2; exit 2 ;;
esac
