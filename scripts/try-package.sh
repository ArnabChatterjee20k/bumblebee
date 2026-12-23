#!/usr/bin/env bash
# Unpacks a packaged bumblebee as the README says, starts it, and fetches its page.
# Usage: scripts/try-package.sh <file> <version>, after `npm run build`
set -euo pipefail

package=$(realpath "$1")
version=$2
page=$(realpath web/dist)
port=7979

folder=$(mktemp -d)
server=
stop() {
  if [ -n "$server" ]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  cd / && rm -rf "$folder" || true
}
trap stop EXIT
cd "$folder"

case "$package" in
  *.zip)
    cp "$package" bumblebee.zip
    powershell -NoProfile -Command "Expand-Archive bumblebee.zip ."
    ;;
  *) tar -xzf "$package" ;;
esac

says=$(bumblebee/bumblebee --version)
echo "$says"
[ "$says" = "bumblebee $version" ] || { echo "It should be version $version."; exit 1; }

# What it prints has the PIN in it, so it isn't shown.
BUMBLEBEE_CONFIG_DIR=settings bumblebee/bumblebee serve --dir received --port $port --no-discovery >started.txt &
server=$!
get() { curl --fail --silent --show-error --noproxy '*' "http://127.0.0.1:$port$1"; }
for _ in $(seq 60); do
  if get /api/info >info.json 2>/dev/null; then break; fi
  sleep 0.5
done
cat info.json
echo
grep -q "\"version\":\"$version\"" info.json

get / >index.html
assets=$(grep -oE '/assets/[^"]+' index.html | sort -u)
[ -n "$assets" ] || { echo "The page is missing."; exit 1; }
for asset in $assets; do
  get "$asset" >asset
  cmp asset "$page$asset"
  echo "served: $asset"
done
echo "$(basename "$package") works"
