#!/usr/bin/env sh
# Makes the two map files the project publishes and prints the pin for them.
# Usage: scripts/make-basemaps.sh <Protomaps build, YYYYMMDD> [output dir] > apps/server/src/services/basemapPin.json
# .github/workflows/basemap.yml runs this and publishes the files; a new pin on main starts it.
# Protomaps deletes a daily build after about a week.
set -eu

BUILD=${1:?usage: scripts/make-basemaps.sh YYYYMMDD [output dir]}
DIR=${2:-data}
TAG=basemap-$BUILD
PMTILES_VERSION=1.31.2
# From the release on GitHub, to change together with the version
PMTILES_SHA256='
3ed7dbf4ec2e6dfe5e25b6f70d1ffc932729f93c86db353bf514dd71010a312f Linux_x86_64
f8bd47e7ea866863489cad588fbaf2f31f42e5821f7a03f009b3769f05801cb1 Linux_arm64
1f0dc02eee6c58312dd6c509faee1b5c32f0596568af1bf51f1b034e7a88a65b Darwin_x86_64
40528f7f616fcbf91207cd48c8fc023d213f6d86c0cbf1f748732803d1880f3d Darwin_arm64
'

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

if command -v pmtiles >/dev/null 2>&1; then
  PMTILES=pmtiles
else
  os=$(uname -s)
  arch=$(uname -m)
  case "$arch" in aarch64) arch=arm64 ;; esac
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  base=https://github.com/protomaps/go-pmtiles/releases/download/v$PMTILES_VERSION
  case "$os" in
    Linux) archive=go-pmtiles_${PMTILES_VERSION}_Linux_$arch.tar.gz ;;
    Darwin) archive=go-pmtiles-${PMTILES_VERSION}_Darwin_$arch.zip ;;
    *)
      echo "no pmtiles build for $os; install one from $base and put it on PATH" >&2
      exit 1
      ;;
  esac
  curl -fsSL -o "$tmp/$archive" "$base/$archive"
  if ! echo "$PMTILES_SHA256" | grep -qx "$(sha256 "$tmp/$archive") ${os}_$arch"; then
    echo "$archive is not the file it was when its checksum was noted here" >&2
    exit 1
  fi
  case "$archive" in
    *.zip) unzip -q "$tmp/$archive" pmtiles -d "$tmp" ;;
    *) tar -xzf "$tmp/$archive" -C "$tmp" pmtiles ;;
  esac
  PMTILES=$tmp/pmtiles
fi

mkdir -p "$DIR"
"$PMTILES" extract "https://build.protomaps.com/$BUILD.pmtiles" "$DIR/$TAG-z8.pmtiles" --maxzoom=8 >&2
# From the file above, so both hold the same data
"$PMTILES" extract "$DIR/$TAG-z8.pmtiles" "$DIR/$TAG-z7.pmtiles" --maxzoom=7 >&2

entry() {
  file=$TAG-z$1.pmtiles
  printf '{\n    "file": "%s",\n    "bytes": %d,\n    "sha256": "%s"\n  }' \
    "$file" "$(wc -c <"$DIR/$file")" "$(sha256 "$DIR/$file")"
}
printf '{\n  "release": "https://github.com/connorgallopo/Tracearr/releases/download/%s",\n  "standard": %s,\n  "full": %s\n}\n' \
  "$TAG" "$(entry 7)" "$(entry 8)"
