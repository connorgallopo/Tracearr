#!/usr/bin/env bash
# Takes the last stable all-in-one image on PostgreSQL 15 to the given one: the move of the database,
# a kill in the middle of it, a volume without the space for it, and the end of the old files.
# Usage: smoke-supervised-move.sh <image>
set -euo pipefail

IMAGE=${1:?usage: smoke-supervised-move.sh <image>}
# Stays at this version. Later ones already have PostgreSQL 18.
OLD_IMAGE=ghcr.io/connorgallopo/tracearr:supervised-3.5.0
PLAYS=50000
work=$(mktemp -d)

cleanup() {
  docker rm -f move move-holder >/dev/null 2>&1 || true
  docker volume rm move-pg move-app move-small-pg move-small-app >/dev/null 2>&1 || true
}
trap 'cleanup; rm -rf "$work"' EXIT
cleanup

# start <image> <volumes> [docker arguments]
start() {
  local image=$1 volumes=$2
  shift 2
  docker rm -f move >/dev/null 2>&1 || true
  docker run -d --name move --network none -v "$volumes-pg:/data/postgres" -v "$volumes-app:/data/tracearr" "$@" "$image" >/dev/null
}

die() {
  docker logs move 2>&1 | tail -80 || true
  docker exec move sh -c 'tail -n 40 /var/log/supervisor/*.log' || true
  echo "::error::$1"
  exit 1
}

health() { docker exec move curl -fs http://127.0.0.1:3000/health || true; }

wait_until_ready() {
  for _ in $(seq 90); do
    [ "$(docker inspect --format '{{.State.Running}}' move)" = true ] || break
    if [[ "$(health)" == *'"mode":"ready"'* ]]; then return; fi
    sleep 2
  done
  die "$1: the app stopped or was not ready after 3 minutes"
}

query() { docker exec move psql -X -w -U postgres -d tracearr -v ON_ERROR_STOP=1 -At -c "SET timezone = 'UTC'" -c "$1" | tail -n +2; }
# Columns by name, because a new version can add some
content() {
  query "SELECT count(*) || ' plays ' || md5(string_agg(concat_ws('|', id, server_user_id, state, media_title,
    ip_address, started_at, stopped_at, duration_ms), ',' ORDER BY id)) FROM sessions"
  query "SELECT count(*) || ' account ' || md5(string_agg(concat_ws('|', id, user_id, username), ',' ORDER BY id))
    FROM server_users"
}

# expect <what> <PostgreSQL version> <state of the move>
expect() {
  wait_until_ready "$1"
  local version state now
  version=$(query 'SHOW server_version_num')
  state=$(docker exec -u tracearr move cat /data/tracearr/database-move.json)
  now=$(content)
  echo "$1: PostgreSQL ${version%????}, $state"
  [ "${version%????}" = "$2" ] || die "$1: PostgreSQL $2 should run"
  [[ "$state" == *"$3"* ]] || die "$1: the state should have $3"
  [ "$now" = "$before" ] || die "$1: the content is not the same: $now"
}

start "$OLD_IMAGE" move
wait_until_ready "the old image"
docker exec -i move psql -X -w -U postgres -d tracearr -v ON_ERROR_STOP=1 -q <<SQL >/dev/null
INSERT INTO servers (name, type, url, token) VALUES ('Smoke', 'plex', 'http://127.0.0.1:1', 'x');
INSERT INTO users (username) VALUES ('viewer');
INSERT INTO server_users (user_id, server_id, external_id, username)
  SELECT u.id, s.id, '1', 'viewer' FROM users u, servers s;
INSERT INTO sessions (server_id, server_user_id, session_key, state, media_type, media_title, ip_address,
    started_at, stopped_at, last_seen_at, duration_ms)
  SELECT u.server_id, u.id, 'k' || n, 'stopped', 'movie', 'Título ' || n % 300, '10.0.0.' || n % 200,
    t, t + interval '1 hour', t + interval '1 hour', 3600000
  FROM server_users u, generate_series(1, $PLAYS) n, LATERAL (SELECT now() - interval '20 minutes' * n AS t) x;
SELECT compress_chunk(c, if_not_compressed => true) FROM show_chunks('sessions', older_than => interval '60 days') c;
SQL
compressed=$(query 'SELECT count(*) FROM timescaledb_information.chunks WHERE is_compressed')
[ "$compressed" -gt 0 ] || die "no chunk of the old database is compressed"
docker stop -t 30 move >/dev/null
start "$OLD_IMAGE" move
wait_until_ready "the old image again"
before=$(content)
echo "before: $before, $compressed compressed chunks"
[[ "$before" == "$PLAYS plays "* ]] || die "the plays were not written"
docker stop -t 30 move >/dev/null

# tmpfs keeps its content for as long as a container has it, so one holds it. The size is below what a
# move asks for, which is 3 GB more than the database.
docker volume create --opt type=tmpfs --opt device=tmpfs --opt o=size=1000m move-small-pg >/dev/null
docker run -d --name move-holder -v move-small-pg:/small --entrypoint sleep "$IMAGE" infinity >/dev/null
docker run --rm -v move-pg:/from:ro -v move-small-pg:/small -v move-app:/app-from:ro -v move-small-app:/app-small \
  --entrypoint sh "$IMAGE" -c 'cp -a /from/. /small/ && cp -a /app-from/. /app-small/'
start "$IMAGE" move-small
expect "too little space" 15 '"reason":"space"'
docker stop -t 30 move >/dev/null
docker rm -f move-holder >/dev/null

start "$IMAGE" move
for _ in $(seq 600); do
  if docker exec move test -d /data/postgres/18.new/pg_upgrade_output.d 2>/dev/null; then break; fi
  sleep 0.1
done
page=$(docker exec move curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/ || true)
during=$(health)
docker kill move >/dev/null
[[ "$during" == *'"moving":true'* && "$page" = 503 ]] ||
  die "no page during the move: / answered ${page:-nothing}, /health ${during:-nothing}"
left=$(docker run --rm -v move-pg:/pg:ro --entrypoint ls "$IMAGE" /pg)
[ "$(grep -xE '18|18\.new' <<<"$left")" = 18.new ] || die "the kill did not hit the move: $left"
start "$IMAGE" move
expect "a move after one that was killed" 18 '"state":"done"'

docker restart -t 30 move >/dev/null
expect "the start after the move" 18 '"state":"done"'
moves=$(docker logs move 2>&1 | grep -c 'Moving the database')
[ "$moves" = 1 ] || die "the database moved $moves times"
seconds_on_18() { docker exec move cut -d' ' -f2 /data/postgres/18/old-database 2>/dev/null || true; }
[ "$(seconds_on_18)" = 0 ] || die "the mark for the old files is not there"
docker stop -t 10 move >/dev/null
code=$(docker inspect --format '{{.State.ExitCode}}' move)
[ "$code" = 0 ] || die "a stop after the move ended with $code"

# The old files go after 7 days. The time is counted in seconds here, and then set to just before that.
docker run --rm --entrypoint cat "$IMAGE" /remove-old-database.sh |
  sed -e 's/^TICK=.*/TICK=2/' -e 's/^STEP=.*/STEP=1/' -e 's/^PATIENCE=.*/PATIENCE=2/' >"$work/remove-old-database.sh"
[ "$(grep -cE '^(TICK=2|STEP=1|PATIENCE=2)$' "$work/remove-old-database.sh")" = 3 ] || die "the times to shorten were not found"
chmod 755 "$work" "$work/remove-old-database.sh"
start "$IMAGE" move -v "$work/remove-old-database.sh:/remove-old-database.sh:ro"
expect "the first start with the old files" 18 '"state":"done"'
for _ in $(seq 60); do
  counted=$(seconds_on_18)
  [ "$counted" = 0 ] || break
  sleep 1
done
[[ "$counted" -gt 0 && "$counted" -lt 600 ]] || die "the time on 18 is not counted: ${counted:-nothing}"
docker exec move test -d /data/postgres/base || die "the old files are gone too early"
docker stop -t 30 move >/dev/null
docker run --rm -v move-pg:/pg --entrypoint sed "$IMAGE" -Ei 's/^([^ ]+) [0-9]+/\1 604790/' /pg/18/old-database
docker start move >/dev/null
for _ in $(seq 120); do
  if ! docker exec move test -e /data/postgres/18/old-database; then break; fi
  sleep 1
done
left=$(docker exec move ls -A /data/postgres | tr '\n' ' ')
echo "after the old files are gone: $left"
[ "$left" = "18 PG_VERSION " ] || die "only 18 and PG_VERSION should be left"
[ "$(docker exec move cat /data/postgres/PG_VERSION)" = 18 ] || die "PG_VERSION should say 18"
docker restart -t 30 move >/dev/null
expect "the start without the old files" 18 '"state":"done"'
