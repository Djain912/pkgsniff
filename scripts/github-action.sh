#!/usr/bin/env bash
# Runs "pkgsniff ci" for the pkgsniff GitHub Action (action.yml at the repository root).
set -euo pipefail

version="${PKGSNIFF_VERSION:-}"
if [ -z "$version" ]; then
  version="$(node -p 'require(process.env.GITHUB_ACTION_PATH + "/package.json").version')"
fi

args=(ci)
base="${PKGSNIFF_BASE:-}"
# A push that creates a branch has no commit before it (all zeros).
if [ -n "$base" ] && [ -z "${base//0/}" ]; then base=''; fi
if [ -n "$base" ]; then
  # actions/checkout fetches one commit by default; fetch the base too.
  if ! git cat-file -e "${base}^{commit}" 2>/dev/null; then
    git fetch --no-tags --quiet --depth=1 origin "$base" || true
  fi
  args+=(--base "$base")
fi
if [ "${PKGSNIFF_STRICT:-false}" = "true" ]; then args+=(--strict); fi
if [ "${PKGSNIFF_AUDIT:-true}" = "false" ]; then args+=(--no-audit); fi

# Never let a pull request's .npmrc choose which pkgsniff runs: install it from public npm
# into an empty folder, with empty npm config files and its own cache. Command-line flags
# override any npm settings in the environment. The runner's proxy and certificate settings
# stay: self-hosted runners behind a company proxy need them, and a pull request can't set them.
sandbox="$(mktemp -d)"
trap 'rm -rf "$sandbox"' EXIT
# Two files: npm refuses to load one file as both the user and the global config.
: > "$sandbox/user.npmrc"
: > "$sandbox/global.npmrc"
printf '{"private":true}\n' > "$sandbox/package.json"
(
  cd "$sandbox"
  npm install --no-save --no-package-lock --ignore-scripts --no-audit --no-fund --no-update-notifier \
    --registry=https://registry.npmjs.org/ \
    --userconfig="$sandbox/user.npmrc" --globalconfig="$sandbox/global.npmrc" \
    --cache="$sandbox/cache" \
    "pkgsniff@${version}"
)

cli="$sandbox/node_modules/pkgsniff/dist/cli.js"
if [ ! -f "$cli" ]; then
  echo "pkgsniff action: npm did not install pkgsniff@${version} from registry.npmjs.org" >&2
  exit 1
fi
node "$cli" "${args[@]}"
