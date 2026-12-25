#!/usr/bin/env bash
# Collects the licences of everything that is built into the program. Fails when one is missing or not in about.toml.
# Usage: scripts/licences.sh <file to write>, after `npm run build`. Needs Rust and jq.
set -euo pipefail

output=$(realpath "$1")
cd "$(dirname "$0")/.."
folder=$(mktemp -d)
trap 'rm -rf "$folder"' EXIT

# The tool only runs here, and never becomes part of the program.
version=0.9.3
tool="$folder/bin/cargo-about"
if [ "$(uname -sm)" = "Linux x86_64" ]; then
  name="cargo-about-$version-x86_64-unknown-linux-musl"
  curl -fsSL -o "$folder/tool.tar.gz" "https://github.com/EmbarkStudios/cargo-about/releases/download/$version/$name.tar.gz"
  echo "3ad1e94ea1e63d69d1961f4fb15ccbbe9575d906111f96d2cb4dce6df48f71b4  $folder/tool.tar.gz" | sha256sum --check --quiet
  mkdir "$folder/bin"
  tar -xzf "$folder/tool.tar.gz" -C "$folder/bin" --strip-components=1
else
  cargo install --quiet --locked --root "$folder" "cargo-about@$version"
fi

cargo fetch --locked
# Frozen: only what is in the lock file and in the libraries themselves.
"$tool" generate --frozen --fail --format json -m crates/cli/Cargo.toml -o "$folder/crates.json"

# One entry for each licence text, with the libraries that it is for. The text of Apache-2.0 is the same for everyone; the others
# name whose copyright it is, so a library has to bring its own,
# or have it in scripts/licences when its package was published without it.
for text in scripts/licences/*.txt; do
  jq -n --arg name "$(basename "$text" .txt)" --rawfile text "$text" '{($name): $text}'
done | jq -s add >"$folder/kept.json"
jq --slurpfile kept "$folder/kept.json" '
  [.licenses[]
    | {id, text, own: (.source_path != null),
       libraries: [.used_by[].crate | select(.name | startswith("bumblebee-share") | not) | "\(.name) \(.version)"]}
    | select(.libraries != [])
    | if .own or .id == "Apache-2.0" then .
      else .libraries[] as $library | $kept[0][$library | split(" ")[0]] as $text
        | if $text then {id, $text, own: true, libraries: [$library]} else .libraries = [$library] end
      end]
  | (map(select((.own or .id == "Apache-2.0") | not) | .libraries[]) | unique) as $without
  | if $without != [] then error("without a licence text of their own: \($without | join(", "))") else . end
' "$folder/crates.json" >"$folder/licences.json"

# What Vite put into the page.
accepted=$(sed -n '/^accepted = \[$/,/^\]/p' about.toml | grep -o '"[^"]*"' | jq -s .)
jq --argjson accepted "$accepted" '
  if . == [] then error("the page has no libraries?") else . end
  # "(MIT OR Apache-2.0)": one that is accepted is enough, and it is the one whose text is there.
  | map((.text // "" | if test("Apache License") then "Apache-2.0" else "" end) as $of
      | .identifier |= (. as $all | ltrimstr("(") | rtrimstr(")") | split(" OR ")
        | if length == 1 then . elif $of != "" then map(select(. == $of)) else map(select(. != "Apache-2.0")) end
        | first // $all))
  | map(if (.identifier | IN($accepted[])) and (.text // "" | length > 100) then . else error("licence of \(.name): \(.identifier)") end)
  | map({id: .identifier, text, libraries: ["\(.name) \(.version)"]})
' web/dist/licences.json >"$folder/page.json"

rust=$(rustc --print sysroot)/share/doc/rust/COPYRIGHT-library.html
{
  echo "bumblebee contains the libraries below. Thank you to everyone who wrote them."
  echo
  echo "SQLite is in it too. It is in the public domain: https://sqlite.org/copyright.html"
  jq -rs '
    add | group_by(.text)
    | map({id: .[0].id, text: .[0].text, libraries: ([.[].libraries[]] | unique)})
    | sort_by(.id, .libraries[0])[]
    | "\n\("=" * 80)\n\(.id): \(.libraries | join(", "))\n\("=" * 80)\n\n\(.text | gsub("\r"; "") | sub("\\s+$"; ""))"
  ' "$folder/licences.json" "$folder/page.json"
  printf '\n%s\nThe standard library of Rust\n%s\n\n' "$(printf '=%.0s' {1..80})" "$(printf '=%.0s' {1..80})"
  sed -E -e 's/<[^>]*>//g' -e 's/&(lt|#60);/</g' -e 's/&(gt|#62);/>/g' -e 's/&(quot|#34);/"/g' \
    -e "s/&#(x27|39);/'/g" -e 's/&amp;/\&/g' "$rust" | cat -s
  printf '\n%s\nmusl, only in the programs for Linux\n%s\n\n' "$(printf '=%.0s' {1..80})" "$(printf '=%.0s' {1..80})"
  cat scripts/licences/musl.txt
} >"$output"
if grep -E '&(#[0-9a-zA-Z]+|[a-z]+);' "$output"; then
  echo "These characters are still written as in HTML."
  exit 1
fi
echo "$(jq -s 'add | map(.libraries[]) | unique | length' "$folder/licences.json" "$folder/page.json") libraries, $(wc -c <"$output") bytes"
