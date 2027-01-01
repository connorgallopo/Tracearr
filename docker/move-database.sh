#!/bin/bash
# Moves the database at the top of the volume from PostgreSQL 15 to 18. The entrypoint runs this
# before anything else opens the database.
# Exit 0: it is in the folder 18, complete and tried out. Anything else: it is still on 15.
#
# The old files are only read, apart from the update of TimescaleDB that 15 needs in any case. The new
# ones are made in 18.new, which gets its name last. Killed at any moment before that, the next start
# removes 18.new and begins again.

set -u

# shellcheck source=docker/database-common.sh
. /database-common.sh

BIN_15=/usr/lib/postgresql/15/bin
BIN_18=/usr/lib/postgresql/18/bin
NEW="$PG_ROOT/18.new"
COPY_SECONDS=0.5
PAUSE_SECONDS=0.2
# A tool that restarts the container during every try would otherwise keep Tracearr from starting
MAX_TRIES=5

cd /tmp || exit 1
WORK=$(mktemp -d /tmp/move-database.XXXXXX) || exit 1
chown postgres:postgres "$WORK"
chmod 755 "$WORK"
page_pid=

# pg_ctl and pg_upgrade wait this long for a server. Its recovery after a crash can take its time.
export PGCTLTIMEOUT=7200
# No other program can reach the servers below: their socket is in a folder of its own
export PGHOST="$WORK" PGPORT=5432
unset PGDATABASE PGUSER PGPASSWORD PGSERVICE PGOPTIONS


# Over what the settings file says. The jobs of TimescaleDB and vacuum have no business in here, and
# the memory is little whatever limit the container had when the settings were made.
SMALL="-c shared_buffers=128MB -c work_mem=16MB -c maintenance_work_mem=64MB -c huge_pages=off \
-c max_parallel_workers_per_gather=0 -c max_parallel_maintenance_workers=0 \
-c logging_collector=off -c autovacuum=off -c max_locks_per_transaction=4096"
SERVER_OPTIONS="$SMALL -c listen_addresses= -c port=5432 -c unix_socket_directories=$WORK \
-c hba_file=$WORK/pg_hba.conf -c timescaledb.max_background_workers=0"

# start_server 15|18 <folder>
start_server() {
    local bin=$BIN_15
    [ "$1" = 18 ] && bin=$BIN_18
    gosu postgres "$bin/pg_ctl" -D "$2" -w -l "$WORK/postgres-$1.log" -o "$SERVER_OPTIONS" start \
        > "$WORK/pg_ctl.log" 2>&1
}
stop_server() {
    [ -f "$2/postmaster.pid" ] || return 0
    local bin=$BIN_15
    [ "$1" = 18 ] && bin=$BIN_18
    gosu postgres "$bin/pg_ctl" -D "$2" -w -m "${3:-fast}" stop > "$WORK/pg_ctl.log" 2>&1
}

cleanup() {
    if [ -n "$page_pid" ]; then
        kill "$page_pid" 2>/dev/null
        wait "$page_pid" 2>/dev/null
    fi
    stop_server 15 "$PG_ROOT" || stop_server 15 "$PG_ROOT" immediate
    if [ -d "$NEW" ]; then
        stop_server 18 "$NEW" immediate
        rm -rf "$NEW"
    fi
    rm -rf "$WORK"
}
trap cleanup EXIT

stay() {
    log "Tracearr goes on with PostgreSQL 15."
    exit 1
}

# stay_for_space <free bytes>
stay_for_space() {
    write_move_state stayed space "\"neededBytes\":$needed_bytes,\"freeBytes\":$1"
    rm -f "$MOVE_REASON" "$MOVE_TRIES"
    warn "The database can't move to PostgreSQL 18 yet: it needs $(in_gb "$needed_bytes") of free space where"
    warn "/data/postgres is, and there is $(in_gb "$1"). It is tried again on the next start."
    stay
}

say_why_it_failed() {
    error "=========================================================="
    error "The database could not be moved to PostgreSQL 18"
    error "=========================================================="
    cat "$MOVE_REASON" 2>/dev/null
    error "=========================================================="
    error "Nothing was lost. This version of the image does not try again, the next one does. To try"
    error "again before that, delete database-move.json in /data/tracearr and restart the container."
}

# What the programs wrote, without the statements that hold passwords
collect_logs() {
    local file lines
    for file in update initdb pg_upgrade postgres-15 postgres-18; do
        # A server says a lot that is no problem
        lines=$(grep -vE " LOG:  |launcher shutting down" "$WORK/$file.log" 2>/dev/null | tail -n 50)
        [ -z "$lines" ] || printf -- '--- %s\n%s\n' "$file" "$lines"
    done
    # pg_upgrade names the file that has the reason
    grep -ohE "$NEW/pg_upgrade_output\.d/[^\" ]+\.(log|txt)" "$WORK/pg_upgrade.log" 2>/dev/null | sort -u |
        while IFS= read -r file; do
            [ -s "$file" ] || continue
            echo "--- $(basename "$file")"
            tail -n 30 "$file"
        done
}

disk_was_full() {
    grep -rhE "$NO_SPACE" "$WORK" "$NEW/pg_upgrade_output.d" 2>/dev/null |
        grep -qv "shared memory"
}

fail() {
    local copied
    if disk_was_full; then
        # What fitted before the disk was full. The free space of a share can be that of all its disks
        stop_server 18 "$NEW" immediate
        copied=$(size_of "$NEW")
        warn "The disk was full before everything was copied."
        rm -rf "$NEW"
        stay_for_space "${copied:-0}"
    fi
    {
        echo "$1"
        collect_logs | tr -d '\r' | grep -viE "password"
    } > "$WORK/reason"
    cp "$WORK/reason" "$MOVE_REASON" && chmod 600 "$MOVE_REASON" && sync "$MOVE_REASON"
    write_move_state stayed failed
    rm -f "$MOVE_TRIES"
    say_why_it_failed
    stay
}

# ---------------------------------------------------------------------------
# Whether to try
# ---------------------------------------------------------------------------

# "again" is for what the owner can change without a new image
if grep -qF '"reason":"failed"' "$MOVE_STATE" 2>/dev/null && ! grep -qF '"again":true' "$MOVE_STATE" &&
    grep -qF "\"image\":\"$(this_image)\"" "$MOVE_STATE"; then
    say_why_it_failed
    stay
fi

mounted=$(mount_in_18)
if [ -n "$mounted" ]; then
    write_move_state stayed failed '"again":true'
    rm -f "$MOVE_REASON" "$MOVE_TRIES"
    error "The database can't move to PostgreSQL 18 while $mounted is a mount of its own."
    error "The new database gets the folder $PG_ROOT/18, and that can't be put where something is"
    error "mounted. Remove this mount and start the container again. A file with settings can be"
    error "mounted there again once the database has moved."
    stay
fi

# Before anything that has to read the whole folder, which can take minutes on a cold disk
gosu tracearr node /moving-page.mjs &
page_pid=$!
step_back
log "Looking at the size of the database and the free space..."

database_bytes=$(size_of "$PG_ROOT/base")
is_number "$database_bytes" || fail "The size of $PG_ROOT/base could not be read."
rm -rf "$NEW" || fail "$NEW is left from an earlier try and could not be removed."

tries=$(cat "$MOVE_TRIES" 2>/dev/null)
is_number "$tries" || tries=0
if [ "$tries" -ge "$MAX_TRIES" ]; then
    fail "The container was stopped or restarted $tries times before the move was done. If a program restarts it when it does not answer, turn that off for the first start."
fi

# btrfs, xfs and others can share the blocks of a file between two copies
mode=copy
sample=$(find "$PG_ROOT/base" -type f -size +15 -print -quit)
if [ -n "$sample" ] && mkdir "$NEW" && cp --reflink=always "$sample" "$NEW/sample" 2>/dev/null; then
    mode=clone
fi
rm -rf "$NEW"

# In MB
max_wal_size=$(gosu postgres "$BIN_15/postgres" -D "$PG_ROOT" -C max_wal_size 2>/dev/null)
is_number "$max_wal_size" || max_wal_size=1024

# Both databases stay for days, and a full disk stops the new one. So there has to be room for what it
# writes in that time: its WAL, which starts out small and grows up to max_wal_size, and 2 GB, as for a
# restore. Shared blocks separate where 18 changes them, which a quarter of the database allows for.
check_space() {
    local copied=$database_bytes free
    [ "$mode" = copy ] || copied=$((database_bytes / 4))
    needed_bytes=$((copied + max_wal_size * 1024 * 1024 + 2 * GIB))
    free=$(free_bytes)
    if is_number "$free" && [ "$free" -lt "$needed_bytes" ]; then
        stay_for_space "$free"
    fi
}
check_space

# ---------------------------------------------------------------------------
# The old database: TimescaleDB to the version that 18 has as well
# ---------------------------------------------------------------------------

write_file "$MOVE_TRIES" tracearr "$((tries + 1))" || warn "Could not write $MOVE_TRIES"

log "=========================================================="
log "Moving the database from PostgreSQL 15 to 18. This happens once."
log "It is $(in_gb "$database_bytes"), and the larger it is, the longer this takes. Leave the container running."
log "The old database stays as it is until the new one has worked for 7 days."
log "=========================================================="
SECONDS=0

# The owner's rules, with a way in for this script
{
    echo "local all postgres trust"
    cat "$PG_ROOT/pg_hba.conf"
} > "$WORK/pg_hba.conf"

# What has to be the same on both sides
content_of() {
    sql -d postgres -Atc "SELECT datname FROM pg_database ORDER BY datname COLLATE \"C\""
    sql -d tracearr -Atc "SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'v', 'm', 'p') ORDER BY relname COLLATE \"C\""
    local table
    for table in users server_users sessions; do
        echo "$table: $(sql -d tracearr -Atc "SELECT count(*) FROM $table" 2>/dev/null)"
    done
} 2>&1

# Databases in which TimescaleDB is not at the version of the running server
databases_left_behind() {
    local database version
    list_databases |
        while IFS= read -r database; do
            version=$(outdated_timescaledb "$database") || version=unknown
            [ -z "$version" ] || echo "$database"
        done
}

# What a restore left and the app drops on its next start: settleRestore in restoreDatabase.ts, with
# the same conditions. A cut off DROP DATABASE makes a database invalid, and pg_upgrade refuses that.
leftover_of_a_restore() {
    [ "$(sql -d tracearr -Atc "SELECT to_regclass('public.sessions') IS NOT NULL")" = t ] || return 0
    sql -d tracearr -Atc "
        SELECT datname, datconnlimit = -2 FROM pg_database
        WHERE datname = 'tracearr_restore'
          AND (datdba = (SELECT datdba FROM pg_database WHERE datname = current_database())
            OR (SELECT rolsuper FROM pg_roles WHERE oid = datdba))
          AND (datconnlimit = -2 OR shobj_description(oid, 'pg_database')
            ~ '^Tracearr restore of \"tracearr\" \{.*\"id\":\"[^\"]*\".*\}$')"
}

log "Preparing the old database..."
if ! start_server 15 "$PG_ROOT"; then
    # Nothing the move did, and it is tried again as soon as this is repaired
    error "PostgreSQL 15 does not start on the database, so it can't be moved either:"
    collect_logs
    rm -f "$MOVE_TRIES"
    stay
fi
/update-timescaledb.sh 2>&1 | tee "$WORK/update.log"

left_behind=$(databases_left_behind)
leftover=$(leftover_of_a_restore)
if [ -n "$leftover" ] && { [[ "$leftover" == *"|t" ]] || grep -qx tracearr_restore <<< "$left_behind"; }; then
    log "Deleting the database tracearr_restore, which a restore that was cut off left behind."
    sql -d postgres -qc 'DROP DATABASE tracearr_restore WITH (FORCE)' 2>&1 | tee -a "$WORK/update.log"
    left_behind=$(databases_left_behind)
fi
[ -z "$left_behind" ] ||
    fail "TimescaleDB could not be updated in: $(tr '\n' ' ' <<< "$left_behind")"

# PostgreSQL 18 does not have adminpack and old_snapshot any more. They are functions to look at the
# server with and hold no data. Where something uses them, pg_upgrade says so.
# Nothing uses the toolkit since 1.4.9, and this image does not have it. The daily statistics of
# earlier versions do. Tracearr makes those anew when it starts, so the move waits for that.
toolkit_in_use=
while IFS= read -r database; do
    PGDATABASE="$database" sql -qc 'SET client_min_messages = warning' \
        -c 'DROP EXTENSION IF EXISTS adminpack' -c 'DROP EXTENSION IF EXISTS old_snapshot' > /dev/null 2>&1
    PGDATABASE="$database" sql -qc 'SET client_min_messages = warning' \
        -c 'DROP EXTENSION IF EXISTS timescaledb_toolkit' >> "$WORK/toolkit.log" 2>&1 || toolkit_in_use=1
done < <(list_databases)
if [ -n "$toolkit_in_use" ]; then
    # Something of the owner's own can use it as well, and that stays
    [ "$tries" -lt $((MAX_TRIES - 1)) ] ||
        fail "The extension timescaledb_toolkit is still in use: $(cat "$WORK/toolkit.log")"
    rm -f "$MOVE_STATE"
    log "Tracearr first has to renew the statistics that a version before 1.4.9 made, which it does"
    log "on this start. The database moves on the next one."
    stay
fi

content_of > "$WORK/content-15"
stop_server 15 "$PG_ROOT" || fail "PostgreSQL 15 did not stop."

# ---------------------------------------------------------------------------
# The new database
# ---------------------------------------------------------------------------

# upgrade clone|copy. The encoding and locale here are only those of the empty database: every other
# one, and the template for new ones, keeps what it has. Neither program syncs, put_in_place does.
upgrade() {
    local checksums=--data-checksums
    # pg_upgrade wants the same on both sides
    [ "$(LC_ALL=C gosu postgres "$BIN_15/pg_controldata" "$PG_ROOT" |
        sed -n 's/^Data page checksum version: *//p')" != 0 ] || checksums=--no-data-checksums
    rm -rf "$NEW"
    install -d -m 700 -o postgres -g postgres "$NEW" || return 1
    gosu postgres "$BIN_18/initdb" -D "$NEW" -U postgres -E UTF8 --locale=C.UTF-8 "$checksums" --no-sync \
        > "$WORK/initdb.log" 2>&1 || return 1
    rm "$WORK/initdb.log"

    # pg_upgrade writes into the folder it runs in
    local pid copied last=0
    local options="$SMALL -c shared_preload_libraries=timescaledb"
    (cd "$WORK" && exec gosu postgres "$BIN_18/pg_upgrade" -U postgres -b "$BIN_15" -B "$BIN_18" \
        -d "$PG_ROOT" -D "$NEW" "--$1" --no-sync --socketdir="$WORK" \
        -o "$options -c hba_file=$WORK/pg_hba.conf" \
        -O "$options") > "$WORK/pg_upgrade.log" 2>&1 &
    pid=$!
    # It copies as fast as the memory takes it, and the disk is then busy with the rest for so long that
    # other programs stand still. So it often waits until the disk has everything, and then leaves the
    # disk to others for a moment.
    touch "$WORK/synced"
    while kill -0 "$pid" 2>/dev/null; do
        sleep "$COPY_SECONDS"
        kill -STOP "$pid" 2>/dev/null
        touch "$WORK/syncing"
        find "$NEW/base" -type f -newer "$WORK/synced" -print0 2>/dev/null | xargs -0 -r sync 2>/dev/null
        mv "$WORK/syncing" "$WORK/synced"
        sleep "$PAUSE_SECONDS"
        kill -CONT "$pid" 2>/dev/null
        if [ $((SECONDS - last)) -ge 60 ]; then
            last=$SECONDS
            copied=$(size_of "$NEW/base")
            log "Still working after $((SECONDS / 60)) min: $(in_gb "${copied:-0}") of $(in_gb "$database_bytes")"
        fi
    done
    wait "$pid"
}

log "Making the new database..."
if ! upgrade "$mode"; then
    [ "$mode" = clone ] || fail "pg_upgrade stopped."
    # A file system can share blocks and still refuse it for some files
    log "The file system did not share the files after all, copying them instead."
    mode=copy
    rm -rf "$NEW"
    check_space
    upgrade copy || fail "pg_upgrade stopped."
fi

check_settings() { gosu postgres "$BIN_18/postgres" -D "$NEW" -C max_connections 2>&1; }

# turn_off <pattern>: comments matching settings out and says so
turn_off() {
    local files=("$NEW/postgresql.conf" "$NEW/postgresql.auto.conf") setting
    while IFS= read -r setting; do
        warn "This setting does not come along: $setting"
    done < <(grep -hiE "$1" "${files[@]}")
    sed -Ei "\#$1#Is/^/# /" "${files[@]}"
}

fresh_settings() {
    warn "PostgreSQL 18 does not start with the settings of the old database, so it gets new ones."
    warn "The old ones are in /data/postgres/18/postgresql.conf.15."
    cp "$PG_ROOT/postgresql.conf" "$NEW/postgresql.conf.15" && chown postgres:postgres "$NEW/postgresql.conf.15"
    cat "$WORK/postgresql.conf" > "$NEW/postgresql.conf"
    : > "$NEW/postgresql.auto.conf"
    write_settings "$NEW"
}

# cat keeps the owner and the rights of the files that initdb made
bring_settings() {
    local file problems line name
    cp "$NEW/postgresql.conf" "$WORK/postgresql.conf"
    for file in postgresql.conf postgresql.auto.conf pg_hba.conf pg_ident.conf; do
        [ -r "$PG_ROOT/$file" ] && cat "$PG_ROOT/$file" > "$NEW/$file"
    done
    # What leads back to the old folder, which is deleted later, or to a file that stays there
    turn_off '^\s*(data_directory|hba_file|ident_file|external_pid_file|include|include_dir|include_if_exists)\b'
    turn_off "^[^#]*$PG_ROOT(/|')"
    grep -qE '^\s*enable_presorted_aggregate\b' "$NEW/postgresql.conf" || {
        echo ""
        echo "# On, COUNT(DISTINCT) sorts all rows first, which takes the filter lists twice as long"
        echo "enable_presorted_aggregate = off"
    } >> "$NEW/postgresql.conf"

    # What 18 doesn't know or accept any more is turned off, and the rest stays
    for _ in $(seq 20); do
        problems=$(check_settings) && return 0
        line=$(sed -nE "s#.* in file \"$NEW/(postgresql(\.auto)?\.conf)\" line ([0-9]+).*#\1:\3#p" <<< "$problems" | head -1)
        name=$(sed -nE 's/.*invalid value for parameter "([a-z_.]+)".*/\1/p' <<< "$problems" | head -1)
        if [ -n "$line" ]; then
            warn "This setting does not come along, PostgreSQL 18 does not accept it: $(sed -n "${line#*:}p" "$NEW/${line%:*}")"
            sed -i "${line#*:}s/^/# /" "$NEW/${line%:*}"
        elif [ -n "$name" ]; then
            turn_off "^\s*${name//./\\.}\b"
        else
            return 1
        fi
    done
    return 1
}

# ---------------------------------------------------------------------------
# Try it out, then switch
# ---------------------------------------------------------------------------

log "Trying out the new database..."
bring_settings || fresh_settings
if ! start_server 18 "$NEW"; then
    tail -n 5 "$WORK/postgres-18.log"
    # Its certificate is in the old folder most of the time
    turn_off '^\s*ssl\b'
    if ! start_server 18 "$NEW"; then
        tail -n 5 "$WORK/postgres-18.log"
        fresh_settings
        start_server 18 "$NEW" || fail "PostgreSQL 18 did not start on the new database."
    fi
fi
/update-timescaledb.sh 2>&1 | tee "$WORK/update.log"
left_behind=$(databases_left_behind)
[ -z "$left_behind" ] ||
    fail "On PostgreSQL 18, TimescaleDB could not be updated in: $(tr '\n' ' ' <<< "$left_behind")"
content_of > "$WORK/content-18"
diff "$WORK/content-15" "$WORK/content-18" > "$WORK/update.log" ||
    fail "The new database does not have the same content as the old one."
stop_server 18 "$NEW" || fail "PostgreSQL 18 did not stop."

rm -rf "$NEW/pg_upgrade_output.d"
# The state of the old database, to see later whether something used it again, and the seconds that
# Tracearr has worked on the new one
control=$(old_control) || fail "$PG_ROOT/global/pg_control could not be read."
if ! { write_file "$NEW/$MOVED_MARK" postgres "$control $MOVING" && put_in_place "$NEW"; }; then
    fail "The new folder could not be put in place."
fi
write_file "$PG_ROOT/18/$MOVED_MARK" postgres "$control 0"

write_move_state "done"
rm -f "$MOVE_REASON" "$MOVE_TRIES"
log "The database is on PostgreSQL 18 now. That took $SECONDS seconds."
exit 0
