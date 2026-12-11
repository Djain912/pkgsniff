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

exec npx --yes "pkgsniff@${version}" "${args[@]}"
