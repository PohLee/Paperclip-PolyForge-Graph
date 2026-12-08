#!/usr/bin/env sh
set -eu

build_only=false
case "${1:-}" in
  -h|--help)
    cat <<'EOF'
Usage: ./install.sh [--build-only | -- <Paperclip CLI options>]

Build PolyForge Graph and register this checkout with a running Paperclip instance.
Use --build-only to prepare the plugin for a container or manual registration.
Set POLYFORGE_PACKS_SOURCE_DIR to an absolute path to select a Stacks source.
EOF
    exit 0
    ;;
  --build-only)
    if [ "$#" -ne 1 ]; then
      printf '%s\n' 'Usage: ./install.sh --build-only' >&2
      exit 2
    fi
    build_only=true
    ;;
  --) shift ;;
  '') ;;
  *)
    printf '%s\n' 'Usage: ./install.sh [--build-only | -- <Paperclip CLI options>]' >&2
    exit 2
    ;;
esac

if ! command -v node >/dev/null 2>&1 || ! node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  process.exit(major > 24 || (major === 24 && minor >= 11) ? 0 : 1);
'; then
  printf '%s\n' 'PolyForge Graph requires Node.js 24.11 or newer.' >&2
  exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
  printf '%s\n' 'PolyForge Graph requires npm.' >&2
  exit 1
fi

cd "$(dirname "$0")"
if [ -z "${POLYFORGE_PACKS_SOURCE_DIR:-}" ]; then
  unset POLYFORGE_PACKS_SOURCE_DIR
fi
if [ -z "${POLYFORGE_PACKS_SOURCE_DIR:-}" ] && [ ! -e ../PolyForge-Stacks ]; then
  stacks_repository=https://github.com/PohLee/PolyForge-Stacks.git
  stacks_revision=f5ebc3f610b5148f783595f116e8271e0ad7c33c
  if ! command -v git >/dev/null 2>&1; then
    printf '%s\n' 'Install Git to fetch PolyForge Stacks, or set POLYFORGE_PACKS_SOURCE_DIR.' >&2
    exit 1
  fi
  stacks_checkout=$(mktemp -d)
  trap 'rm -rf -- "$stacks_checkout"' EXIT
  git -C "$stacks_checkout" init --quiet
  git -C "$stacks_checkout" fetch --quiet --depth=1 "$stacks_repository" "$stacks_revision"
  git -C "$stacks_checkout" checkout --quiet --detach FETCH_HEAD
  export POLYFORGE_PACKS_SOURCE_DIR
  POLYFORGE_PACKS_SOURCE_DIR=$(node -p 'process.argv[1]' "$stacks_checkout")
fi

npm ci --include=dev --no-audit --no-fund
npm run build

if [ "$build_only" = true ]; then
  printf '%s\n' 'Build complete. Install the checkout from the Paperclip host using its local directory path.'
  exit 0
fi

installation=$(npm exec --yes --package=paperclipai@2026.1117.0 -- paperclipai plugin install . "$@" --json)
printf '%s\n' "$installation" | node -e '
  const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (result.status !== "ready") {
    console.error(`Paperclip plugin status: ${result.status ?? "unknown"}`);
    if (result.lastError) console.error(result.lastError);
    process.exitCode = 1;
  } else {
    console.log(`Installed ${result.pluginKey} v${result.version} (${result.status}).`);
  }
'
