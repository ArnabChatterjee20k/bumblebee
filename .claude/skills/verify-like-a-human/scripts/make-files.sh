#!/usr/bin/env bash
# Makes the files the scenarios use: ordinary ones, big ones and awkward ones.
#
# Usage: make-files.sh <new-folder> [big-size-in-MiB, default 300]
set -euo pipefail

[ $# -ge 1 ] || { echo "usage: make-files.sh <new-folder> [big-size-in-MiB]" >&2; exit 2; }
out="$1"
big="${2:-300}"
[ ! -e "$out" ] || { echo "$out exists already; choose a new folder" >&2; exit 2; }

random() { head -c "$1" /dev/urandom; }
chunk=$((8 * 1024 * 1024))

mkdir -p "$out/holiday/day 1/morning" "$out/holiday/day 2" "$out/many" "$out/odd" "$out/twins/a" "$out/twins/b"

# An ordinary folder
random 3500000 > "$out/holiday/day 1/IMG_0001.jpg"
random 4200000 > "$out/holiday/day 1/morning/IMG_0002.jpg"
random 25000000 > "$out/holiday/day 2/VID_0003.mp4"
echo "Bring sunscreen" > "$out/holiday/notes.txt"

# One big file, for pausing and pulling the plug
random "$((big * 1024 * 1024))" > "$out/big.bin"

# Many small ones
for i in $(seq 1 2000); do echo "note $i $RANDOM" > "$out/many/note-$i.txt"; done

# Sizes around the 8 MiB chunk
: > "$out/odd/empty.txt"
random 1 > "$out/odd/one-byte"
random "$((chunk - 1))" > "$out/odd/chunk-minus-1.bin"
random "$chunk" > "$out/odd/chunk.bin"
random "$((chunk + 1))" > "$out/odd/chunk-plus-1.bin"

# Names people really have
echo a > "$out/odd/Rechnung März (final) (2).pdf"
echo b > "$out/odd/ছবি 📷.png"
echo c > "$out/odd/100% real #1 & more?.txt" 2>/dev/null || true
echo d > "$out/odd/.hidden"
echo e > "$out/odd/no extension"
echo f > "$out/odd/it's a \"quote\".txt" 2>/dev/null || true
echo g > "$out/odd/<img src=x onerror=alert(1)>.txt" 2>/dev/null || true
echo h > "$out/odd/$(printf 'long%.0s' $(seq 1 60)).txt"
echo i > "$out/odd/archive.tar.gz"

# Same name, different content
echo first > "$out/twins/a/report.txt"
echo second > "$out/twins/b/report.txt"

(cd "$out" && find . -type f | wc -l | xargs echo "files:" && du -sh . | cut -f1 | xargs echo "size: ")
