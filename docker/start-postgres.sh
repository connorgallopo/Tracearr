#!/bin/bash
# PostgreSQL for supervisord, which calls this again whenever it has ended by itself. If it ended
# because the disk is full, the old database that a move left can be deleted first. What PostgreSQL
# said decides, because the free space of an Unraid share can be that of all its disks together.

set -u

# shellcheck source=docker/database-common.sh
. /database-common.sh

make_room() {
    if ! ended_for_space; then return; fi
    if ! delete_old_database ended "$WORKED_SECONDS" 0 "PostgreSQL 18 stopped because the disk is full. Tracearr has worked on it for more than an hour, so the old database of PostgreSQL 15 goes now and not after 7 days." &&
        [ ! -e "$ERRORS_SEEN.told" ]; then
        say_disk_is_full "PostgreSQL 18 stopped because of that, and Tracearr can't work without it." "$KEPT"
        touch "$ERRORS_SEEN.told"
    fi
}

if [ "$PG_DATA" = "$PG_ROOT/18" ] && old_database_is_there; then
    # In a group of its own and not waited for in the foreground: bash would only hear of a stop when
    # it is done, and Docker kills after 10 s. What is left then goes on another start.
    set -m
    make_room > >(tee /proc/1/fd/1 2>/dev/null) &
    trap 'kill -- -$! 2>/dev/null; exit 0' INT TERM
    wait $!
    trap - INT TERM
    set +m
fi

stat -c '%i %s' "$POSTGRES_ERRORS" > "$ERRORS_SEEN" 2>/dev/null
exec gosu postgres "$PG_BIN/postgres" -D "$PG_DATA"
