#!/usr/bin/env bash
# Starts the all-in-one image once and stops it during a query.
# Usage: smoke-supervised.sh <image>
set -euo pipefail

IMAGE=${1:?usage: smoke-supervised.sh <image>}
work=$(mktemp -d)
cleanup() {
  docker rm -fv smoke >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

failed=0
fail() {
  echo "::error::$1"
  failed=1
}

# An owner's own GeoIP database, on a mount the container may not change
docker run --rm --entrypoint cat "$IMAGE" /app/data/GeoLite2-City.mmdb >"$work/city.mmdb"
docker run -d --name smoke -v "$work/city.mmdb:/app/data/GeoLite2-City.mmdb:ro" "$IMAGE" >/dev/null

ready=0
for _ in $(seq 90); do
  [ "$(docker inspect --format '{{.State.Running}}' smoke)" = true ] || break
  if docker exec smoke curl -fs http://127.0.0.1:3000/health | grep -q '"mode":"ready"'; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" != 1 ]; then
  docker logs smoke
  docker cp smoke:/var/log/supervisor "$work/logs"
  find "$work/logs" -name '*.log' -exec tail -n +1 {} +
  echo "::error::the app stopped or was not ready after 3 minutes"
  exit 1
fi

layer=$(docker inspect --size --format '{{.SizeRw}}' smoke)
echo "writable layer after start: $layer bytes"
if [ "$layer" -ge 10000000 ]; then
  fail "starting the container wrote $layer bytes into its own layer"
fi

script=$(docker exec smoke curl -fs http://127.0.0.1:3000/ | grep -o 'assets/[^"]*\.js' | head -1)
encoding=$(docker exec smoke curl -fs -o /dev/null -w '%header{content-encoding}' -H 'Accept-Encoding: br' "http://127.0.0.1:3000/$script")
echo "$script comes with content-encoding: ${encoding:-none}"
if [ "$encoding" != br ]; then
  fail "the web app's files are not compressed"
fi

docker exec -d smoke gosu postgres psql -c 'SELECT pg_sleep(120)'
running=0
for _ in $(seq 30); do
  running=$(docker exec smoke gosu postgres psql -Atc "SELECT count(*) FROM pg_stat_activity WHERE query = 'SELECT pg_sleep(120)'")
  [ "$running" = 1 ] && break
  sleep 1
done
if [ "$running" != 1 ]; then
  echo "::error::the test query did not start"
  exit 1
fi

docker stop -t 10 smoke >/dev/null
code=$(docker inspect --format '{{.State.ExitCode}}' smoke)
echo "exit code of a stop during a query: $code"
if [ "$code" != 0 ]; then
  fail "a stop during a query did not finish inside 10 seconds"
fi

exit "$failed"
