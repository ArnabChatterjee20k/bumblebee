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
    # The tar of Windows. The one of Git Bash can't read zip files.
    "$(cygpath "$SYSTEMROOT")/System32/tar.exe" -xf "$(cygpath -w "$package")"
    ;;
  *) tar -xzf "$package" ;;
esac

says=$(bumblebee/bumblebee --version)
echo "$says"
[ "$says" = "bumblebee $version" ] || { echo "It should be version $version."; exit 1; }

for library in SQLite preact tokio "standard library of Rust"; do
  grep -q "$library" bumblebee/THIRD-PARTY-LICENCES.txt || { echo "The licence of $library is missing."; exit 1; }
done

# This machine may have more installed than those of other people, so starting here proves little.
case "$(uname -s)" in
  Linux)
    if readelf -d bumblebee/bumblebee | grep NEEDED; then
      echo "It needs libraries that some Linux systems don't have."
      exit 1
    fi
    ;;
  Darwin)
    otool -L bumblebee/bumblebee
    if otool -L bumblebee/bumblebee | tail -n +2 | grep -vE '^[[:space:]]+(/usr/lib|/System)/'; then
      echo "It needs libraries that don't come with macOS."
      exit 1
    fi
    oldest=$(otool -l bumblebee/bumblebee | awk '!found && ($1 == "minos" || $1 == "version") {print $2; found = 1}')
    echo "oldest macOS: $oldest"
    [ "$oldest" = 11.0 ] || { echo "The README says macOS 11."; exit 1; }
    ;;
  *)
    needed=$(objdump -p bumblebee/bumblebee.exe | sed -n 's/.*DLL Name: //p' | sort -fu)
    echo "$needed"
    [ -n "$needed" ] || { echo "Can't see which DLLs it needs."; exit 1; }
    # Those that every Windows 10 has. VCRUNTIME140.dll is not one of them.
    if echo "$needed" | grep -viE '^(advapi32|bcrypt|bcryptprimitives|combase|crypt32|iphlpapi|kernel32|ncrypt|ntdll|ole32|oleaut32|secur32|shell32|user32|userenv|ws2_32|api-ms-win-(core|crt)-[a-z0-9-]+)\.dll$'; then
      echo "It needs DLLs that don't come with Windows."
      exit 1
    fi
    ;;
esac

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
