#!/usr/bin/env bash
# Creates or updates the labels the workflow uses. Safe to run again; leaves other labels alone.
# Usage: scripts/labels.sh [owner/repo]
set -euo pipefail

repo="${1:-ArnabChatterjee20k/bumblebee}"

label() {
  local name="$1" color="$2" description="$3"
  if gh api -X PATCH "repos/$repo/labels/${name// /%20}" \
    -f color="$color" -f description="$description" --silent 2>/dev/null; then
    echo "updated: $name"
  else
    gh api "repos/$repo/labels" -f name="$name" -f color="$color" -f description="$description" --silent
    echo "created: $name"
  fi
}

label "status: backlog" ededed "Ready to be picked up"
label "status: in-progress" fbca04 "An agent is working on it"
label "status: in-review" 0e8a16 "Being reviewed and verified"

label "P0" b60205 "Broken for everyone"
label "P1" d93f0b "Needed for the first release"
label "P2" fbca04 "Should be done"
label "P3" c5def5 "Nice to have"

for area in core server web direct e2e repo docs; do
  label "area: $area" 1d76db "Work on $area"
done

label "found-by: verifier" 5319e7 "Found by using the app like a person"
label "found-by: reviewer" 5319e7 "Found by reading the code"
label "needs-owner" e99695 "Only the owner can do this"
