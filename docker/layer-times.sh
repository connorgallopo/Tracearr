#!/bin/sh
# Gives everything in a folder one time, made from the content of its files. A layer with the folder
# keeps its digest while the files stay the same, so an update does not download it again. The time
# has to change when a file does: the ETags of the map and of the web app's files are made from it.
# Usage: layer-times.sh <folder>
set -eu
export LC_ALL=C

sum=$(cd "$1" && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -c1-7)
find "$1" -exec touch -hd "@$((1000000000 + 0x$sum))" {} +
