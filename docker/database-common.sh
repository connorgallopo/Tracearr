# shellcheck shell=bash disable=SC2034
# What the entrypoint, the scripts it runs and those of supervisord share. Sourced, never run.

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

log() { echo -e "${GREEN}[Tracearr]${NC} $1"; }
warn() { echo -e "${YELLOW}[Tracearr]${NC} $1"; }
error() { echo -e "${RED}[Tracearr]${NC} $1"; }

# A database of PostgreSQL 18 is in the folder 18 of the volume. One that an earlier image made with
# 15 is at the top, and stays there beside the folder for a while after it has moved.
PG_ROOT=/data/postgres
# Lies in 18 for as long as the database it came from is still at the top. Has the state of that one,
# the seconds in which Tracearr has worked on 18, and whether the statistics are done.
MOVED_MARK=old-database
GIB=$((1024 * 1024 * 1024))

# Read by apps/server/src/services/databaseMove.ts
MOVE_STATE=/data/tracearr/database-move.json
# Why a move failed, for the log of every start until it works
MOVE_REASON=/data/tracearr/database-move.log
MOVE_TRIES=/data/tracearr/.database-move-tries

# -X because a settings file could hold a statement that runs first, -w because nobody is here to type
# a password if pg_hba.conf asks for one
sql() { psql -X -w -U postgres "$@"; }

# Every database that can be opened. A DROP DATABASE that was cut off leaves one that can't.
list_databases() {
    sql -d postgres -Atc "SELECT datname FROM pg_database WHERE datallowconn AND datconnlimit <> -2
        ORDER BY datname <> 'tracearr', datname"
}

# The version of TimescaleDB in the database $1, if it is not the one of the running server. With
# disable_load the library of that version, which may not be here, is left alone.
outdated_timescaledb() {
    PGDATABASE="$1" PGOPTIONS='-c timescaledb.disable_load=on' sql -Atc \
        "SELECT extversion FROM pg_extension JOIN pg_available_extensions ON name = extname
         WHERE extname = 'timescaledb' AND extversion <> default_version"
}

# The environment can't change this one, unlike APP_VERSION
this_image() {
    sed -E 's/.*"version":"([^"]*)".*"commit":"([^"]*)".*/\1 \2/' /app/.build-info.json | tr -cd 'A-Za-z0-9 ._+-'
}

# write_file <path> <owner> <text>. After a power cut the file has the old text or the new one, never
# half of it or none.
write_file() {
    printf '%s\n' "$3" > "$1.new" && chmod 644 "$1.new" && sync "$1.new" || return 1
    # Not every volume lets the owner be set
    chown "$2:$2" "$1.new" 2>/dev/null || true
    mv -f "$1.new" "$1" && { sync "$(dirname "$1")" || true; }
}

# write_move_state done | stayed <reason> [more fields]
write_move_state() {
    local fields="\"state\":\"$1\"${2:+,\"reason\":\"$2\"}${3:+,$3}"
    write_file "$MOVE_STATE" tracearr "{$fields,\"at\":\"$(date -u +%FT%TZ)\",\"image\":\"$(this_image)\"}" ||
        warn "Could not write $MOVE_STATE"
}

# What is mounted at the folder 18 or in it. Nothing can be renamed over that.
mount_in_18() {
    awk -v folder="$PG_ROOT/18" '$5 == folder || index($5, folder "/") == 1 { print $5; exit }' /proc/self/mountinfo
}

# Whether $1 has something in it that only a database has, complete or not
holds_database_parts() {
    local part
    for part in base global pg_wal pg_xact "$MOVED_MARK"; do
        [ ! -e "$1/$part" ] || return 0
    done
    return 1
}

# Makes way for a new database, where 18 is something else: Docker leaves an empty file where one was
# mounted, and an owner can have put something there.
make_room_for_18() {
    local aside
    [ -e "$PG_ROOT/18" ] || return 0
    [ -z "$(mount_in_18)" ] && ! holds_database_parts "$PG_ROOT/18" || return 1
    find "$PG_ROOT/18" -type f -empty -delete
    find "$PG_ROOT/18" -depth -type d -empty -delete
    [ -e "$PG_ROOT/18" ] || return 0
    aside="$PG_ROOT/18.found-$(date -u +%Y%m%d-%H%M%S)"
    mv -T "$PG_ROOT/18" "$aside" || return 1
    warn "$PG_ROOT/18 had files that are not a database. They are in $aside now."
}

# Gives a finished folder its name. mv would copy and delete where a file system refuses to rename,
# and a copy that is cut off looks finished. Everything has to be on the disk before, or the name can
# get there first. initdb syncs each file by itself, because syncing a whole file system does nothing
# on FUSE, which is what the shares of Unraid are.
put_in_place() {
    local made absent=
    gosu postgres /usr/lib/postgresql/18/bin/initdb -D "$1" --sync-only > /dev/null || return 1
    sync -f "$1" || return 1
    made=$(stat -c %Y "$1/PG_VERSION") || return 1
    make_room_for_18 || return 1
    [ -e "$PG_ROOT/18" ] || absent=1
    if ! node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$1" "$PG_ROOT/18" && [ -e "$1" ]; then
        # Where a folder is spread over several disks, a part of it can have its new name already. That
        # part goes, but only what this run made: 18 was not there before, and no file in it is older.
        if [ -n "$absent" ] && [ -z "$(mount_in_18)" ] &&
            [ -z "$(find "$PG_ROOT/18" -type f ! -newermt "@$((made - 1))" -print -quit 2>&1)" ]; then
            rm -rf "$PG_ROOT/18"
        fi
        return 1
    fi
    # It has its name already, so these can't fail the caller any more
    sync "$PG_ROOT" || true
    sync -f "$PG_ROOT" || true
}

is_number() { [[ "$1" =~ ^[0-9]+$ ]]; }
in_gb() { awk -v bytes="$1" 'BEGIN { printf "%.2f GB", bytes / 1024 ^ 3 }'; }
size_of() { du -sb "$1" 2>/dev/null | cut -f1; }

# Leaves the processor and the disk to others first. Not every kernel and disk listens to ionice.
step_back() {
    renice -n 10 -p $$ > /dev/null 2>&1 || true
    ionice -c 2 -n 7 -p $$ 2>/dev/null || true
}

free_bytes() { df --output=avail -B1 "$PG_ROOT" 2>/dev/null | tail -1 | tr -d ' '; }
disk_is_nearly_full() {
    local free
    free=$(free_bytes)
    is_number "$free" && [ "$free" -lt "$GIB" ]
}

# ---------------------------------------------------------------------------
# The old database after a move. delete_old_database is the only way it goes, and nothing here deletes
# as long as one of its conditions can't be found out.
# ---------------------------------------------------------------------------
WORKED_SECONDS=3600

# Everything PostgreSQL 15 has in its folder. Nothing else at the top is touched. global is last: its
# pg_control says whether something has used the old database since the move, to the very end.
OLD_FILES=(
    pg_wal base pg_commit_ts pg_dynshmem pg_logical pg_multixact pg_notify pg_replslot pg_serial
    pg_snapshots pg_stat pg_stat_tmp pg_subtrans pg_tblspc pg_twophase pg_xact
    postgresql.conf postgresql.auto.conf pg_hba.conf pg_ident.conf
    postmaster.opts postmaster.pid global
)

# What the database at the top looks like, to compare it later
old_control() {
    [ -s "$PG_ROOT/global/pg_control" ] || return 1
    cksum < "$PG_ROOT/global/pg_control" | tr ' ' '-'
}

# read_mark [folder]: sets MARK_CONTROL, MARK_SECONDS and MARK_STATISTICS. The seconds are MOVING from
# before the new folder gets its name until the move is over, which counts as 0 here.
MOVING=moving
read_mark() {
    MARK_CONTROL='' MARK_SECONDS='' MARK_STATISTICS=''
    read -r MARK_CONTROL MARK_SECONDS MARK_STATISTICS 2>/dev/null < "${1:-$PG_ROOT/18}/$MOVED_MARK" || true
    [ "$MARK_SECONDS" != "$MOVING" ] || MARK_MOVING=1
    # 7 digits are 115 days. More is damage, and the shell can't compare it either.
    [[ "$MARK_SECONDS" =~ ^[0-9]{1,7}$ ]] || MARK_SECONDS=0
    MARK_SECONDS=$((10#$MARK_SECONDS))
    [[ "$MARK_CONTROL" =~ ^[0-9]+-[0-9]+$ ]]
}

old_database_is_there() { [ -f "$PG_ROOT/18/$MOVED_MARK" ]; }

# readable_database <folder> 15|18: complete, and its own program finds nothing wrong with pg_control
readable_database() {
    local part said
    [ "$(tr -d '[:space:]' 2>/dev/null < "$1/PG_VERSION")" = "$2" ] || return 1
    for part in base pg_wal pg_xact global/pg_filenode.map; do
        [ -e "$1/$part" ] || return 1
    done
    # A wrong checksum is only a warning there, which 15 writes in capitals and 18 does not
    said=$(LC_ALL=C "/usr/lib/postgresql/$2/bin/pg_controldata" "$1" 2>&1) || return 1
    [[ "$said" == *"Database cluster state:"* && "${said,,}" != *warning* ]]
}

# Where Tracearr answers. With HOST set to one address, only there.
health_url() {
    local address=${HOST:-0.0.0.0}
    case "$address" in
        0.0.0.0 | ::) address=127.0.0.1 ;;
        *:*) address="[$address]" ;;
    esac
    echo "http://$address:${PORT:-3000}/health"
}
# Neither a connection nor a query waits for long
query() {
    PGCONNECT_TIMEOUT=10 PGOPTIONS='-c statement_timeout=10s' timeout 30 \
        psql -X -w -At postgresql://tracearr:tracearr@127.0.0.1:5432/tracearr -c "$1"
}
is_ready() { curl -fsg --noproxy '*' -m 10 "$(health_url)" | grep -q '"mode":"ready"'; }
works_on_18() {
    is_ready &&
        [ "$(query 'SHOW data_directory' 2>/dev/null)" = "$PG_ROOT/18" ]
}

POSTGRES_ERRORS=/var/log/supervisor/postgres-error.log
# The file and how long it was when PostgreSQL started last. Only within one life of the container.
ERRORS_SEEN=/tmp/postgres-errors-seen

NO_SPACE='No space left on device|Disk quota exceeded'

# file_that_did_not_fit <byte to start at> ended|any: the last file that PostgreSQL could not write for
# lack of space, after this place in its log. With "ended" only if that ended PostgreSQL: a PANIC after it
# was ready, or a FATAL if it never was. A FATAL after that ends a connection.
file_that_did_not_fit() {
    tail -c +$(($1 + 1)) "$POSTGRES_ERRORS" 2>/dev/null | awk -v any="$([ "$2" != any ] || echo 1)" -v no_space="$NO_SPACE" '
        /database system is ready to accept connections/ && !any { ready = 1; file = ""; next }
        $0 !~ "(ERROR|FATAL|PANIC):.*: (" no_space ")" { next }
        any && /could not write init file/ { file = "global/pg_internal.init"; next }
        (any || /PANIC:/ || (/FATAL:/ && !ready)) && /"[^"]+"[^"]*$/ {
            file = $0; sub(/^.*(ERROR|FATAL|PANIC):[^"]*"/, "", file); sub(/".*/, "", file)
        }
        END { print file }'
}

# Whether a file that PostgreSQL named is in the folder of 18 and on the disk of the old database. Inside
# its folder it names files without a leading slash. A file of the WAL can come with its name alone.
is_beside_the_old_database() {
    local folder device
    case "$1" in
        '' | /* | pg_tblspc/* | *..*) return 1 ;;
        */*) folder=${1%%/*} ;;
        *) if [[ "$1" =~ ^[0-9A-F]{24}$ ]]; then folder=pg_wal; else folder=.; fi ;;
    esac
    device=$(stat -L -c %d "$PG_ROOT/18/$folder" 2>/dev/null) &&
        [ "$device" = "$(stat -L -c %d "$PG_ROOT/base" 2>/dev/null)" ]
}

# Whether PostgreSQL 18 has just ended because the disk is full
ended_for_space() {
    local inode size now
    read -r inode size 2>/dev/null < "$ERRORS_SEEN" || return 1
    now=$(stat -c '%i %s' "$POSTGRES_ERRORS" 2>/dev/null) || return 1
    # Another file means that supervisord began a new one, and a part of the run is in the old one
    is_number "$size" && [ "${now% *}" = "$inode" ] && [ "${now#* }" -ge "$size" ] || return 1
    is_beside_the_old_database "$(file_that_did_not_fit "$size" ended)"
}

# Whether PostgreSQL could write another 1 MB beside its database. 1 if the disk or a quota is full, 2 if
# it fails for another reason, which SPACE_CHECK has then: a volume can be read-only.
# As postgres, because some file systems keep a reserve for root, and random, because some compress.
space_for_a_file() {
    SPACE_CHECK=$(
        trap 'rm -f "$PG_DATA/space-check"' EXIT
        trap 'exit 2' HUP INT TERM
        LC_ALL=C gosu postgres dd if=/dev/urandom of="$PG_DATA/space-check" bs=64k count=16 conv=fsync 2>&1
    ) && return 0
    [[ "$SPACE_CHECK" =~ $NO_SPACE ]] && return 1
    return 2
}

# Whether the database of Tracearr can be opened in PostgreSQL 18, apart from the space that opening it
# can take. psql ends with 2 if it got no connection, and only its own words say why: the log also has
# those of other connections.
opens_but_for_space() {
    local said status=0
    said=$(LC_ALL=C query 'SELECT 1 FROM sessions LIMIT 1' 2>&1) || status=$?
    [ "$status" = 0 ] || { [ "$status" = 2 ] && [[ "$said" =~ $NO_SPACE ]]; }
}

# Whether PostgreSQL 18 runs, and the disk is full. It can go on for long like that, and let nobody in.
runs_without_space() {
    local look full
    [ "$(sed -n 2p "$PG_ROOT/18/postmaster.pid" 2>/dev/null)" = "$PG_ROOT/18" ] &&
        is_beside_the_old_database space-check && opens_but_for_space || return 1
    for look in 1 2; do
        [ "$look" = 1 ] || sleep 5
        full=0
        space_for_a_file || full=$?
        case "$full" in
            0) KEPT="It stays, because there is still room for a new file, perhaps on another disk of the same share." ;;
            2) KEPT="It stays, because a new file can't be written for another reason than a full disk: $(head -1 <<< "$SPACE_CHECK")" ;;
        esac
        [ "$full" = 1 ] || return 1
    done
}

# What a script that runs has counted beyond the mark, which a full disk does not let it write
COUNTED_SECONDS=0

# may_delete_old_database <proof> <seconds>: whether every condition holds. If not, KEPT says what is
# missing. Returns 2 if that is only the proof, which is one of these, looked at right now:
#   answers   Tracearr is ready on PostgreSQL 18
#   ended     PostgreSQL 18 has ended because the disk is full
#   refuses   PostgreSQL 18 runs, and the disk is full
# Tracearr has to have worked on 18 for that many seconds, and never less than an hour.
may_delete_old_database() {
    local needed=$WORKED_SECONDS control
    KEPT="It stays, because $PG_ROOT/18/$MOVED_MARK can't be read."
    read_mark || return 1
    [ "$COUNTED_SECONDS" -le "$MARK_SECONDS" ] || MARK_SECONDS=$COUNTED_SECONDS
    [ "$2" -le "$needed" ] || needed=$2
    KEPT="It stays until Tracearr has worked on PostgreSQL 18 for an hour, and that was $((MARK_SECONDS / 60)) minutes so far."
    [ "$MARK_SECONDS" -ge "$needed" ] || return 1
    KEPT="It stays, because its file global/pg_control can't be read."
    control=$(old_control) || return 1
    KEPT="It stays, because an earlier image has used it again after the move. What it recorded then is not in the new one."
    [ "$control" = "$MARK_CONTROL" ] || return 1
    KEPT="It stays, because the new database in $PG_ROOT/18 is damaged or not complete."
    readable_database "$PG_ROOT/18" 18 || return 1
    KEPT="It stays, because PostgreSQL 18 has not shown that it works."
    case "$1" in
        answers) works_on_18 ;;
        ended) ended_for_space ;;
        refuses) runs_without_space ;;
        *) false ;;
    esac || return 2
    KEPT=
}

# delete_old_database <proof> <seconds> <pause> <what to say>. In small steps with a pause after
# each, because deleting a lot at once keeps some disks busy for long.
delete_old_database() {
    local name before after
    may_delete_old_database "$1" "$2" || return 1
    log "$4"
    before=$(free_bytes)
    # First, so that an image without 18 finds a database it can't run and deletes nothing. A full disk
    # can refuse it until the WAL is gone.
    write_file "$PG_ROOT/PG_VERSION" postgres 18 2>/dev/null || true
    for name in "${OLD_FILES[@]}"; do
        if [ "$name" = base ] || [ "$name" = pg_wal ]; then
            # shellcheck disable=SC2016
            find -H "$PG_ROOT/$name" -type f -print0 2>/dev/null |
                xargs -0 -r -n 20 sh -c 'rm -f -- "$@"; sleep "$0"' "$3"
        fi
        rm -rf "${PG_ROOT:?}/$name" || warn "Could not delete $PG_ROOT/$name"
        [ "$name" != pg_wal ] || [ "$(cat "$PG_ROOT/PG_VERSION" 2>/dev/null)" = 18 ] ||
            write_file "$PG_ROOT/PG_VERSION" postgres 18
    done
    rm -f "$PG_ROOT/PG_VERSION.new" "$PG_ROOT/18/$MOVED_MARK"
    after=$(free_bytes)
    log "The old database is gone. There is $(in_gb "${after:-0}") of free space now, before it was $(in_gb "${before:-0}")."
}

# say_disk_is_full <what it means> <what happens to the old database>
say_disk_is_full() {
    error "=========================================================="
    error "The disk with $PG_ROOT is full or nearly full"
    error "=========================================================="
    error "$1"
    error "The old database of PostgreSQL 15 takes $(in_gb "$(du -sbc "$PG_ROOT/base" "$PG_ROOT/pg_wal" 2>/dev/null | tail -1 | cut -f1)") there."
    error "$2"
    error "Free up some space on this disk and restart the container. If there is nothing else to delete"
    error "and you don't need the old database any more, delete everything in $PG_ROOT except"
    error "the folder 18 and the file PG_VERSION. The folder 18 is the database that Tracearr uses now."
    error "=========================================================="
}

# A rename over several disks that was cut off leaves a part of the new database in 18 and the rest in
# 18.new. The move can begin again, if 15 is as it was before and nothing says that the move was over.
undo_half_a_rename() {
    local new="$PG_ROOT/18.new" folder control=
    holds_database_parts "$PG_ROOT/18" && holds_database_parts "$new" || return 0
    [ -z "$(mount_in_18)" ] || return 0
    ! grep -qF '"state":"done"' "$MOVE_STATE" 2>/dev/null || return 0
    for folder in "$PG_ROOT/18" "$new"; do
        [ -f "$folder/$MOVED_MARK" ] || continue
        MARK_MOVING=
        # Two marks, or one that has been counted on, are not from such a rename
        read_mark "$folder" && [ -n "$MARK_MOVING" ] && [ -z "$control" ] || return 0
        control=$MARK_CONTROL
    done
    [ -n "$control" ] && [ "$(old_control)" = "$control" ] && readable_database "$PG_ROOT" 15 || return 0
    warn "The last start ended while the new database got its place. The old one is as it was, and the move"
    warn "begins again."
    rm -rf "$PG_ROOT/18" "$new"
}

# The settings of a new database, added to the file that initdb made in $1
write_settings() {
    cat >> "$1/postgresql.conf" <<EOF
shared_preload_libraries = 'timescaledb'
listen_addresses = '127.0.0.1'
port = 5432
log_timezone = 'UTC'
timezone = 'UTC'
# Enable Timescale License
timescaledb.license = timescale
# Disable TimescaleDB telemetry
timescaledb.telemetry_level = off
# Cap tuple decompression per DML transaction (TimescaleDB's default, set
# explicitly because earlier releases wrote 0 = unlimited here, which let one
# UPDATE decompress unbounded history into memory and OOM the container).
# Migrations and imports that need more grant it per-session/per-transaction.
timescaledb.max_tuples_decompressed_per_dml_transaction = 100000
# Increase lock table size for TimescaleDB hypertables with many chunks
# Default (64) is far too low - hypertables with 1000+ chunks need locks on each chunk + indexes
# Memory cost: 4096 * max_connections * ~256 bytes = ~100MB at 100 connections (trivial)
max_locks_per_transaction = 4096
# On, COUNT(DISTINCT) sorts all rows first, which takes the filter lists twice as long
enable_presorted_aggregate = off
EOF
}
