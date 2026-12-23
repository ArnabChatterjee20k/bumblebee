#!/usr/bin/env bash
# Stops the review unless the GitHub CLI is installed and can read the repository.
# Uses only the REST API: GraphQL and `gh auth status` don't work in cloud sessions.
# Usage: preflight.sh [owner/repo]
set -euo pipefail

fail() {
  echo "PREFLIGHT FAILED: $1" >&2
  echo "Do not start the review. Ask the user to run:  ! gh auth login   (then retry)" >&2
  exit 1
}

command -v gh >/dev/null 2>&1 || fail "the GitHub CLI (gh) is not installed: https://cli.github.com"

login=$(gh api user --jq .login 2>/dev/null) || fail "gh cannot call the API (not logged in, or the token expired or was revoked)"

if [ $# -ge 1 ] && [ -n "$1" ]; then
  gh api "repos/$1" --silent >/dev/null 2>&1 || fail "logged in as $login, but cannot read $1"
fi

echo "gh OK: logged in as $login"
