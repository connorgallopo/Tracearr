#!/usr/bin/env sh
# Puts the world map that ships in the image at data/basemap.pmtiles.
# The release, size and checksum come from apps/server/src/services/basemapPin.json; a file that
# does not match is replaced, and anything else that comes back fails.
# Usage: scripts/fetch-basemap.sh
# BASEMAP_RELEASE overrides where the file comes from, for files that are not published yet
# (file:///path/to/folder).
set -eu

cd "$(dirname "$0")/.."
PIN=apps/server/src/services/basemapPin.json
OUT=data/basemap.pmtiles

pin() {
  sed -n "$1"' s/.*"'"$2"'": *"\{0,1\}\([^",]*\).*/\1/p' "$PIN" | head -n 1
}
RELEASE=${BASEMAP_RELEASE:-$(pin '' release)}
FILE=$(pin '/"standard"/,/}/' file)
BYTES=$(pin '/"standard"/,/}/' bytes)
SHA256=$(pin '/"standard"/,/}/' sha256)

matches() {
  [ -f "$1" ] && [ "$(wc -c <"$1" | tr -d ' ')" = "$BYTES" ] || return 1
  if command -v sha256sum >/dev/null 2>&1; then
    sum=$(sha256sum "$1")
  else
    sum=$(shasum -a 256 "$1")
  fi
  [ "${sum%% *}" = "$SHA256" ]
}

if matches "$OUT"; then
  echo "basemap: $OUT is $FILE"
  exit 0
fi

mkdir -p data
trap 'rm -f "$OUT.part"' EXIT
if ! curl -fsSL --retry 3 -o "$OUT.part" "$RELEASE/$FILE"; then
  echo "basemap: could not download $RELEASE/$FILE" >&2
  echo "The World Map workflow publishes it. Run this again once that has finished." >&2
  exit 1
fi
if ! matches "$OUT.part"; then
  echo "basemap: $RELEASE/$FILE is not the file pinned in $PIN ($BYTES bytes, sha256 $SHA256)" >&2
  exit 1
fi
mv "$OUT.part" "$OUT"
echo "basemap: $OUT is now $FILE"
