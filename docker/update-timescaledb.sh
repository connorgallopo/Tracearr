#!/bin/bash
# Brings TimescaleDB in every database of the running server to the version this image has.
# The image has no libraries of most earlier versions, and until the update has run every query in a
# database that is still at one of them fails.
# Always exits 0: the caller starts either way, and what failed is in the log.

set -u

# shellcheck source=docker/database-common.sh
. /database-common.sh

# The update has to be the first statement of its session. Any other loads the library of the version
# the database is at. The server does not log what fails: that a database has no TimescaleDB is no
# news, and the rest is printed here.
update_database() {
    local version output
    if version=$(outdated_timescaledb "$1" 2>/dev/null); then
        [ -n "$version" ] || return 0
        echo "[Tracearr] Updating TimescaleDB from $version in the database \"$1\""
    fi
    output=$(PGDATABASE="$1" PGOPTIONS='-c lc_messages=C -c log_min_messages=fatal -c lock_timeout=60s' sql \
        -c 'ALTER EXTENSION timescaledb UPDATE' 2>&1) && return
    [[ "$output" == *'extension "timescaledb" does not exist'* ]] && return

    echo "[Tracearr] =========================================================="
    echo "[Tracearr] ERROR: TimescaleDB could not be updated in the database \"$1\""
    echo "[Tracearr] =========================================================="
    echo "$output"
    echo "[Tracearr] Until this update has run, queries in \"$1\" can fail. It is tried again on the next start."
    echo "[Tracearr] =========================================================="
}

# postgres goes first, because the list of the others is read in it
update_database postgres
if ! databases=$(list_databases); then
    echo "[Tracearr] ERROR: could not list the databases, updating TimescaleDB only in \"tracearr\""
    databases=tracearr
fi
while IFS= read -r database; do
    [ "$database" = postgres ] || update_database "$database"
done <<< "$databases"
exit 0
