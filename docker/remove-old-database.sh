#!/bin/bash
# After a move to PostgreSQL 18, supervisord runs this beside the new database. It deletes the old files
# at the top of the volume once Tracearr has worked on 18 for 7 days, and ends. After an hour of work on
# 18 they also go when the disk is nearly full, or full and nobody gets into the database any more.
# Only the time in which Tracearr answers counts, and a restart loses 10 minutes of it at most.

set -u

# shellcheck source=docker/database-common.sh
. /database-common.sh

KEEP_SECONDS=$((7 * 24 * 60 * 60))
# How often the count of the work on 18 is saved, and how often Tracearr and the disk are looked at
TICK=600
STEP=15
# Ticks to wait for a quiet moment at most
PATIENCE=72

# Whether the number of free bytes says so, or PostgreSQL since the last look, where the number is wrong
errors_read=$(stat -c %s "$POSTGRES_ERRORS" 2>/dev/null || echo 0)
disk_seems_full() {
    local from=$errors_read
    errors_read=$(stat -c %s "$POSTGRES_ERRORS" 2>/dev/null || echo 0)
    [ "$errors_read" -ge "$from" ] || from=0
    disk_is_nearly_full || is_beside_the_old_database "$(file_that_did_not_fit "$from" any)"
}

# make_room [seconds waited for Tracearr]: in the first minute of a start nothing is said, it may just be slow
told=
make_room() {
    local proof=refuses
    disk_seems_full || return 0
    ! disk_is_nearly_full || ! works_on_18 || proof=answers
    if delete_old_database "$proof" "$WORKED_SECONDS" 0.1 "The disk with $PG_ROOT is full or nearly full. Tracearr has worked on PostgreSQL 18 for $((COUNTED_SECONDS / 3600)) h, so the old database of PostgreSQL 15 goes now and not after 7 days."; then
        exit
    fi
    end_if_it_is_gone
    if [ -z "$told" ] && [ "${1:-60}" -ge 60 ]; then
        say_disk_is_full "PostgreSQL can't go on for long without space." "$KEPT"
        told=1
    fi
}

wait_for_18() {
    local waited=0
    until works_on_18; do
        make_room "$waited"
        sleep "$STEP"
        waited=$((waited + STEP))
        [ "$waited" -ne 3600 ] ||
            warn "Tracearr has not answered at $(health_url) for an hour. The old database of PostgreSQL 15 stays until it has worked for 7 days."
    done
}

# Counts only the steps in which Tracearr answers
wait_a_tick() {
    local waited=0
    while [ "$waited" -lt "$TICK" ]; do
        make_room
        sleep "$STEP"
        waited=$((waited + STEP))
        ! is_ready || COUNTED_SECONDS=$((COUNTED_SECONDS + STEP))
    done
}

# Nothing runs in the database, and the computer has a processor to spare
is_quiet() {
    [ "$(query "SELECT count(*) FROM pg_stat_activity
        WHERE state = 'active' AND backend_type = 'client backend' AND pid <> pg_backend_pid()" 2>/dev/null)" = 0 ] &&
        awk -v cpus="$(nproc)" '{ exit !($1 < cpus) }' /proc/loadavg
}
wait_for_a_quiet_moment() {
    local ticks=0
    until is_quiet || [ "$ticks" -ge "$PATIENCE" ]; do
        wait_a_tick
        ticks=$((ticks + 1))
    done
}

# start-postgres.sh can have deleted the old database meanwhile, and the mark must not come back
end_if_it_is_gone() { old_database_is_there || exit 0; }
save() {
    end_if_it_is_gone
    write_file "$PG_ROOT/18/$MOVED_MARK" postgres "$MARK_CONTROL $COUNTED_SECONDS $statistics" 2>/dev/null
    [ -d "$PG_ROOT/base" ] || rm -f "$PG_ROOT/18/$MOVED_MARK"
    end_if_it_is_gone
}

[ "${PG_DATA:-}" = "$PG_ROOT/18" ] && old_database_is_there || exit 0
step_back
exec > >(tee /proc/1/fd/1 2>/dev/null) 2>&1

if ! read_mark; then
    warn "$PG_ROOT/18/$MOVED_MARK can't be read, so the old database of PostgreSQL 15 stays. If you don't need it, delete everything in $PG_ROOT except the folder 18 and the file PG_VERSION."
    exit
fi
COUNTED_SECONDS=$MARK_SECONDS statistics=$MARK_STATISTICS
if [ ! -e "$PG_ROOT/base" ] && [ ! -e "$PG_ROOT/global/pg_control" ]; then
    # The deletion ended just before its last step
    rmdir "$PG_ROOT/global" 2>/dev/null
    rm -f "$PG_ROOT/18/$MOVED_MARK"
    exit
fi
if ! now=$(old_control); then
    warn "The old database of PostgreSQL 15 in $PG_ROOT has no readable global/pg_control, so it can't be told whether something used it since the move. It stays. If you don't need it, delete everything in $PG_ROOT except the folder 18 and the file PG_VERSION."
    exit
fi

if [ "$now" != "$MARK_CONTROL" ]; then
    warn "The old database of PostgreSQL 15 was used again after the move, by an earlier image for one."
    warn "Tracearr goes on with the one of 18, and what the old one recorded since is not in it. So the old"
    warn "one stays. If you don't need it, delete everything in $PG_ROOT except the folder 18"
    warn "and the file PG_VERSION."
    exit
fi

needed=$KEEP_SECONDS
reason="Tracearr has worked on PostgreSQL 18 for 7 days, deleting the old database of PostgreSQL 15."
if [ "$(cat "$PG_ROOT/PG_VERSION" 2>/dev/null)" = 18 ] && [ "$COUNTED_SECONDS" -ge "$WORKED_SECONDS" ]; then
    needed=$WORKED_SECONDS
    reason="Deleting the rest of the old database of PostgreSQL 15."
fi

wait_for_18
while [ "$COUNTED_SECONDS" -lt "$needed" ]; do
    wait_a_tick
    save
    wait_for_18
    # Most statistics came along with the move, and the start of Tracearr comes first
    if [ -z "$statistics" ] && { is_quiet || [ "$COUNTED_SECONDS" -ge $((PATIENCE * TICK)) ]; }; then
        PGOPTIONS='-c vacuum_cost_delay=10ms -c maintenance_work_mem=64MB' \
            vacuumdb -w -U postgres --all --analyze-only --missing-stats-only > /dev/null 2>&1 ||
            warn "Could not collect statistics for the new database, autovacuum will do it"
        statistics='done'
        save
    fi
done
wait_for_a_quiet_moment
refused=
until delete_old_database answers "$needed" 0.1 "$reason"; do
    [ -n "$refused" ] || warn "The old database of PostgreSQL 15 was to be deleted. $KEPT"
    refused=1
    wait_a_tick
    end_if_it_is_gone
done
