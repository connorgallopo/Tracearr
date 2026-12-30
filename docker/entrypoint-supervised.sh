#!/bin/bash
set -e

# shellcheck source=docker/database-common.sh
. /database-common.sh

# Create log directory
mkdir -p /var/log/supervisor

# =============================================================================
# Increase file descriptor limit for TimescaleDB
# =============================================================================
# TimescaleDB creates many chunks (each a separate table with multiple files).
# The default soft limit (1024) can be exhausted with large datasets.
# Docker's default hard limit is typically 1048576, so this should succeed.
if ulimit -n 65536 2>/dev/null; then
    log "File descriptor limit set to 65536"
else
    warn "Could not increase file descriptor limit (current: $(ulimit -n))"
fi

# =============================================================================
# Timezone configuration
# =============================================================================
if [ -n "$TZ" ] && [ "$TZ" != "UTC" ]; then
    if [ -f "/usr/share/zoneinfo/$TZ" ]; then
        ln -snf "/usr/share/zoneinfo/$TZ" /etc/localtime
        echo "$TZ" > /etc/timezone
        log "Timezone set to $TZ"
    else
        warn "Invalid timezone '$TZ', using UTC"
    fi
fi

# =============================================================================
# Resolve _FILE env vars (Docker Secrets support)
# =============================================================================
for var in DATABASE_URL REDIS_URL JWT_SECRET COOKIE_SECRET ENCRYPTION_KEY; do
    file_var="${var}_FILE"
    file_path=$(printenv "$file_var" 2>/dev/null) || file_path=''
    current_val=$(printenv "$var" 2>/dev/null) || current_val=''

    [ -z "$file_path" ] && continue

    if [ -n "$current_val" ]; then
        warn "Both $var and ${file_var} are set; using $var"
    elif [ ! -f "$file_path" ]; then
        error "${file_var}=${file_path} but file not found"
        exit 1
    elif [ ! -r "$file_path" ]; then
        error "${file_var}=${file_path} exists but is not readable"
        exit 1
    else
        val=$(tr -d '\r' < "$file_path")
        if [ -z "$val" ]; then
            error "${file_var} file is empty: ${file_path}"
            exit 1
        fi
        export "$var=$val"
        log "Loaded $var from ${file_var}"
    fi
done

# =============================================================================
# Generate secrets if not provided
# =============================================================================
mkdir -p /data/tracearr

if [ -z "$JWT_SECRET" ]; then
    if [ -f /data/tracearr/.jwt_secret ]; then
        export JWT_SECRET=$(cat /data/tracearr/.jwt_secret)
        log "Loaded JWT_SECRET from persistent storage"
    else
        export JWT_SECRET=$(openssl rand -hex 32)
        echo "$JWT_SECRET" > /data/tracearr/.jwt_secret
        chmod 600 /data/tracearr/.jwt_secret
        log "Generated new JWT_SECRET"
    fi
fi

if [ -z "$COOKIE_SECRET" ]; then
    if [ -f /data/tracearr/.cookie_secret ]; then
        export COOKIE_SECRET=$(cat /data/tracearr/.cookie_secret)
        log "Loaded COOKIE_SECRET from persistent storage"
    else
        export COOKIE_SECRET=$(openssl rand -hex 32)
        echo "$COOKIE_SECRET" > /data/tracearr/.cookie_secret
        chmod 600 /data/tracearr/.cookie_secret
        log "Generated new COOKIE_SECRET"
    fi
fi

# ENCRYPTION_KEY also keys destination secrets; without it they derive from JWT_SECRET
# Load existing key if present (for backward compatibility), but don't generate new ones
if [ -z "$ENCRYPTION_KEY" ] && [ -f /data/tracearr/.encryption_key ]; then
    export ENCRYPTION_KEY=$(cat /data/tracearr/.encryption_key)
    log "Loaded ENCRYPTION_KEY from persistent storage (legacy token migration and destination secrets)"
fi

# =============================================================================
# Which PostgreSQL runs, and where its database is
# =============================================================================
# Everything below, supervisord.conf and start-tracearr.sh go by these two
use_postgres() {
    export PG_BIN="/usr/lib/postgresql/$1/bin"
    export PG_DATA="$2"
}

# What PG_VERSION in $1 says, or nothing
version_in() { tr -d '[:space:]' 2>/dev/null < "$1/PG_VERSION" || true; }

# Apart from what an earlier start left or put aside in here
has_files() {
    [ -n "$(find "$1" -mindepth 1 -maxdepth 1 ! -name 18.new ! -name '18.found-*' -print -quit 2>/dev/null)" ]
}

# Whether $1 holds a database that PostgreSQL $2 made. PG_VERSION can get lost or end up empty.
find_database() {
    [ -n "$(version_in "$1")" ] && return 0
    [ -f "$1/global/pg_control" ] || return 1
    warn "PG_VERSION missing in $1 but database files exist - attempting recovery"
    warn "This can happen after filesystem issues or interrupted shutdowns"
    write_file "$1/PG_VERSION" postgres "$2" || warn "Could not write $1/PG_VERSION"
    log "Created PG_VERSION file, will attempt to start existing database"
}

# =============================================================================
# Initialize PostgreSQL if needed
# =============================================================================
# Made under another name and renamed last: a first start that is cut off leaves nothing that looks
# like a database, and the next one begins again.
create_database() {
    local new="$PG_ROOT/18.new"
    use_postgres 18 "$PG_ROOT/18"
    rm -rf "$new"
    chown postgres:postgres "$PG_ROOT"
    install -d -m 700 -o postgres -g postgres "$new"
    gosu postgres "$PG_BIN/initdb" -D "$new" -E UTF8 --locale=C.UTF-8 --no-data-checksums

    write_settings "$new"

    # Allow local connections
    cat > "$new/pg_hba.conf" <<EOF
local all all trust
host all all 127.0.0.1/32 md5
EOF

    # Start PostgreSQL temporarily to create database and user
    gosu postgres "$PG_BIN/pg_ctl" -D "$new" -w start

    log "Creating tracearr database and user..."
    gosu postgres psql -X -c "CREATE USER tracearr WITH PASSWORD 'tracearr' SUPERUSER;"
    gosu postgres psql -X -c "CREATE DATABASE tracearr OWNER tracearr;"
    gosu postgres psql -X -d tracearr -c "CREATE EXTENSION IF NOT EXISTS timescaledb;"
    gosu postgres psql -X -d tracearr -c "GRANT ALL PRIVILEGES ON DATABASE tracearr TO tracearr;"
    gosu postgres psql -X -d tracearr -c "GRANT ALL ON SCHEMA public TO tracearr;"

    # Stop PostgreSQL (supervisord will start it)
    gosu postgres "$PG_BIN/pg_ctl" -D "$new" -w stop

    put_in_place "$new"
    rm -f "$MOVE_STATE" "$MOVE_REASON" "$MOVE_TRIES"
    log "PostgreSQL initialized successfully"
}

# Ensure data directory exists (may not if bind mount path is new)
mkdir -p "$PG_ROOT"

# A second container on the same volume would delete the files a move is making, and run the database
# it is reading. A file system without locks answers with something other than 1, and goes on.
exec 9< "$PG_ROOT"
locked=0
flock -n 9 || locked=$?
if [ "$locked" = 1 ]; then
    error "Another container is preparing the database in $PG_ROOT right now. Two can't use the same"
    error "volume. This one ends, and nothing was changed."
    exit 1
fi

data_loss_banner() {
    error "=========================================================="
    error "DATA LOSS PREVENTION: Database appears corrupt or missing"
    error "=========================================================="
    error ""
}

undo_half_a_rename
PG_FOUND=$(version_in "$PG_ROOT")
MOUNTED=$(mount_in_18)
if holds_database_parts "$PG_ROOT/18" && holds_database_parts "$PG_ROOT/18.new" &&
    ! readable_database "$PG_ROOT/18" 18; then
    data_loss_banner
    error "$PG_ROOT/18 is not complete, and $PG_ROOT/18.new has a part of a database"
    error "as well. A start that was cut off can leave that. Nothing was changed."
    error ""
    if [ -f "$PG_ROOT/global/pg_control" ]; then
        error "$PG_ROOT itself still has the database from before the move to PostgreSQL 18."
        error "To go back to it, rename or delete both folders and restart the container."
    else
        error "If this is a new install, delete both folders and restart the container."
    fi
    error "=========================================================="
    exit 1
elif find_database "$PG_ROOT/18" 18; then
    use_postgres 18 "$PG_ROOT/18"
    log "PostgreSQL data directory exists, skipping initialization"
elif holds_database_parts "$PG_ROOT/18"; then
    # The folder gets its name when everything is in it, so something was lost since. What lies at the
    # top is older, and running that would pass for the database.
    data_loss_banner
    error "The database is in $PG_ROOT/18, but PG_VERSION and global/pg_control are missing there."
    error "Nothing was changed. Check your disk, and restore the folder if you have a copy of it."
    error ""
    if [ -f "$PG_ROOT/global/pg_control" ]; then
        error "$PG_ROOT itself still has the database from before the move to PostgreSQL 18."
        error "To go back to it, without anything recorded since, rename or delete the folder"
        error "$PG_ROOT/18 and restart the container."
    else
        error "To start over with an empty database, delete the folder $PG_ROOT/18 and the file"
        error "$PG_ROOT/PG_VERSION and restart the container. You can then restore a backup."
    fi
    error "=========================================================="
    exit 1
elif [ -n "$MOUNTED" ] && { [ "$PG_FOUND" = 18 ] || grep -qF '"state":"done"' "$MOVE_STATE" 2>/dev/null; }; then
    # What is at the top would run instead, and it is from before the move
    data_loss_banner
    error "The database has moved to $PG_ROOT/18, but it is not there, and"
    error "$MOUNTED is a mount of its own, which can hide it."
    error "Nothing was changed. Remove this mount and start the container again."
    error "=========================================================="
    exit 1
elif [ "$PG_FOUND" = 18 ] && [ "$FORCE_DB_REINIT" != "true" ]; then
    data_loss_banner
    error "The file PG_VERSION in $PG_ROOT says that the database is in the folder 18, and there is"
    error "none in it. Nothing was changed. Check your volume mounts and your disk."
    error ""
    error "To start over with an empty database, delete the file $PG_ROOT/PG_VERSION"
    error "and restart the container. You can then restore a backup."
    error "=========================================================="
    exit 1
elif [ "$PG_FOUND" != 18 ] && find_database "$PG_ROOT" 15; then
    PG_FOUND=$(version_in "$PG_ROOT")
    if [ "$PG_FOUND" != 15 ]; then
        error "The database in $PG_ROOT belongs to PostgreSQL $PG_FOUND. This image runs databases that"
        error "Tracearr's all-in-one image made, and nothing was changed. Check your volume mounts."
        exit 1
    fi
    use_postgres 15 "$PG_ROOT"
    log "PostgreSQL 15 data directory exists, skipping initialization"
elif [ -n "$MOUNTED" ]; then
    error "$MOUNTED is a mount of its own, and a new database can't be put where"
    error "something is mounted. Remove this mount and start the container again. A file with settings"
    error "can be mounted there again once the database exists."
    exit 1
else
    log "Initializing PostgreSQL database..."
    make_room_for_18

    # Check if this looks like an existing installation (secrets or tables exist)
    # If secrets exist but postgres is empty, volumes may have been disconnected
    # Secrets that come from the environment are not in the volume
    EXISTING_INSTALL=false
    if [ -f /data/tracearr/.jwt_secret ] || [ -f /data/tracearr/.cookie_secret ] || has_files "$PG_ROOT/base"; then
        EXISTING_INSTALL=true
    fi

    # Files but no database: could be corrupt or a volume mount issue. 18.new is what a first start
    # leaves when it is cut off, and says nothing about either.
    if has_files "$PG_ROOT"; then
        if [ "$EXISTING_INSTALL" = true ] && [ "$FORCE_DB_REINIT" != "true" ]; then
            data_loss_banner
            error "Found an existing installation but PostgreSQL data is invalid."
            error "This usually means:"
            error "  1. Volume was not properly mounted after container update"
            error "  2. Database was corrupted"
            error ""
            error "If this is a FRESH INSTALL, set: FORCE_DB_REINIT=true"
            error "If this is an UPDATE, check your volume mounts!"
            error ""
            error "Your data may still exist in a Docker volume."
            error "Run: docker volume ls | grep tracearr"
            error "=========================================================="
            exit 1
        fi
        warn "Data directory has no valid database (missing global/pg_control)"
        warn "Initializing fresh database..."
        find "$PG_ROOT" -mindepth 1 -maxdepth 1 ! -name '18.found-*' -exec rm -rf {} +
    # Note: Existing secrets (JWT/cookie) don't indicate data loss risk since
    # they only affect auth sessions, not actual data. If postgres is empty,
    # there's no user data to protect anyway.
    elif [ "$EXISTING_INSTALL" = true ]; then
        warn "Found existing secrets but empty database - initializing fresh"
        warn "Previous sessions will be invalidated (users will need to log in again)"
    fi
    create_database
fi

# Ensure data directories exist and have correct ownership and permissions
# This handles fresh installs, upgrades, and bind mounts to new paths
mkdir -p /data/redis /data/tracearr
# Only recurse if ownership is wrong (avoids slow walk on large data dirs)
if [ "$(stat -c %U "$PG_ROOT" 2>/dev/null)" != "postgres" ] || [ "$(stat -c %U "$PG_DATA" 2>/dev/null)" != "postgres" ]; then
    log "Fixing PostgreSQL data directory ownership..."
    chown -R postgres:postgres "$PG_ROOT" || warn "Could not change the owner of everything in $PG_ROOT"
fi
# PostgreSQL requires data directory to be 0700 or 0750 - some filesystems
# (especially Unraid's FUSE-based mounts) may not preserve these permissions
chmod 700 "$PG_ROOT" "$PG_DATA"

# =============================================================================
# Clean up stale PostgreSQL lock files from unclean shutdowns
# =============================================================================
# If the container crashed or was killed during operation, postmaster.pid may
# be left behind, preventing PostgreSQL from starting. This is safe in containers
# due to PID namespace isolation - old PIDs from previous container runs cannot
# match real processes in the new container.
remove_stale_lock() {
    [ -f "$PG_DATA/postmaster.pid" ] || return 0
    PG_PID=$(head -1 "$PG_DATA/postmaster.pid" 2>/dev/null || echo "")
    if [ -z "$PG_PID" ]; then
        # Empty or corrupted pid file - safe to remove
        warn "Removing empty/corrupted postmaster.pid file"
        rm -f "$PG_DATA/postmaster.pid"
    elif ! kill -0 "$PG_PID" 2>/dev/null; then
        # PID doesn't exist - stale from previous container run
        warn "Removing stale postmaster.pid (PID $PG_PID not running)"
        rm -f "$PG_DATA/postmaster.pid"
    fi
}
remove_stale_lock

# =============================================================================
# A database of PostgreSQL 15 moves to 18 here
# =============================================================================
# Its files belong to postgres by now, no lock file is in the way and nothing runs yet. Whatever
# happens in there, what is on disk afterwards decides.
if [ "$PG_DATA" = "$PG_ROOT" ]; then
    /move-database.sh || true
    if [ -s "$PG_ROOT/18/PG_VERSION" ]; then
        use_postgres 18 "$PG_ROOT/18"
    fi
    # Only if the script was killed, and what it had started was not
    [ ! -f "$PG_DATA/postmaster.pid" ] || gosu postgres "$PG_BIN/pg_ctl" -D "$PG_DATA" -w -m fast stop || true
    remove_stale_lock
elif [ -f "$PG_DATA/$MOVED_MARK" ]; then
    # The last start can have ended between the move and its note
    MARK_MOVING=
    if read_mark && [ -n "$MARK_MOVING" ]; then
        write_file "$PG_DATA/$MOVED_MARK" postgres "$MARK_CONTROL 0" || warn "Could not write $PG_DATA/$MOVED_MARK"
    fi
    grep -qF '"state":"done"' "$MOVE_STATE" 2>/dev/null || write_move_state "done"
    rm -f "$MOVE_REASON" "$MOVE_TRIES"
elif grep -qF '"state":"stayed"' "$MOVE_STATE" 2>/dev/null; then
    rm -f "$MOVE_STATE"
fi

exec 9<&-

# Images that only know PostgreSQL 15 look for this file at the top. Without it they take the volume
# for an empty one and clear it. With it they refuse to run, or run the old database if that is there.
if [ "$PG_DATA" = "$PG_ROOT/18" ] && [ -z "$(version_in "$PG_ROOT")" ]; then
    version=18
    [ ! -f "$PG_ROOT/global/pg_control" ] || version=15
    write_file "$PG_ROOT/PG_VERSION" postgres "$version" || warn "Could not write $PG_ROOT/PG_VERSION"
fi

# A full disk stops PostgreSQL. Nothing is deleted here, because 18 has not shown yet that it runs:
# remove-old-database.sh does it once it is up, start-postgres.sh when it ends for lack of space.
rm -f "$ERRORS_SEEN" "$ERRORS_SEEN.told"
if [ "$PG_DATA" = "$PG_ROOT/18" ] && old_database_is_there && disk_is_nearly_full; then
    missing=0
    may_delete_old_database answers "$WORKED_SECONDS" || missing=$?
    if [ "$missing" = 2 ]; then
        warn "Less than 1 GB is free where $PG_ROOT is. The old database of PostgreSQL 15 is deleted as soon as PostgreSQL 18 is up."
    else
        say_disk_is_full "PostgreSQL stops when nothing is left." "$KEPT"
    fi
fi

# Below, programs write into the settings file. On a full disk they would leave half of it.
SETTINGS_FIT=true
if ! space_for_a_file; then
    SETTINGS_FIT=false
    warn "There is no room for a new file in $PG_DATA, so the settings of PostgreSQL stay as they are."
fi

if [ "$(stat -c %U /data/redis 2>/dev/null)" != "redis" ]; then
    log "Fixing Redis data directory ownership..."
    chown -R redis:redis /data/redis || warn "Could not change the owner of everything in /data/redis"
fi
if [ "$(stat -c %U /data/tracearr 2>/dev/null)" != "tracearr" ]; then
    log "Fixing Tracearr data directory ownership..."
    chown -R tracearr:tracearr /data/tracearr ||
        warn "Could not change the owner of everything in /data/tracearr"
fi
# Separate bind mounts that the /data/tracearr check above does not reach
for dir in "$IMAGE_CACHE_DIR" /data/backup; do
    mkdir -p "$dir" || warn "Could not create $dir"
    if [ "$(stat -c %U "$dir" 2>/dev/null)" != "tracearr" ]; then
        log "Fixing $dir ownership..."
        chown -R tracearr:tracearr "$dir" || warn "Could not change the owner of everything in $dir"
    fi
done
# The backup command runs as root, and before 3.5.0 it left this folder with root. The app then could
# make no backup and restore none. Only that folder and the folders directly in it, and no link.
backup_tmp="${BACKUP_DIR:-/data/backup}/tmp"
if [ -d "$backup_tmp" ]; then
    find "$backup_tmp" -maxdepth 1 -type d ! -user tracearr -exec chown -h tracearr:tracearr {} + ||
        warn "Could not change the owner of $backup_tmp"
fi
if [ "$(stat -c %U /app 2>/dev/null)" != "tracearr" ]; then
    log "Fixing application directory ownership..."
    chown -R tracearr:tracearr /app || warn "Could not change the owner of everything in /app"
else
    # Only what is wrong: a chown of the basemap copies it into the container layer. -h leaves the
    # targets of the GeoIP links alone, which may be mounted read-only or gone
    # A GeoIP file mounted read-only in here keeps its owner, and the app only reads it
    find /app/data \( ! -user tracearr -o ! -group tracearr \) -exec chown -h tracearr:tracearr {} + ||
        warn "Could not change the owner of everything in /app/data"
fi

# =============================================================================
# Tune PostgreSQL for available resources (runs every startup)
# =============================================================================
# timescaledb-tune automatically optimizes PostgreSQL settings based on
# available RAM and CPU. Safe to run repeatedly - recalculates if resources change.
#
# IMPORTANT: timescaledb-tune reads /proc/meminfo which shows HOST memory,
# not container limits. We detect container memory limits and pass them explicitly.
if [ "$SETTINGS_FIT" = true ] && command -v timescaledb-tune &> /dev/null; then
    TUNE_MEMORY=""
    MEMORY_SOURCE=""
    CGROUP_MB=""

    # Priority 1: User-specified memory limit via environment variable
    if [ -n "${PG_MAX_MEMORY:-}" ]; then
        TUNE_MEMORY="$PG_MAX_MEMORY"
        MEMORY_SOURCE="PG_MAX_MEMORY"
    # Priority 2: Detect container cgroup v2 memory limit (modern Docker/Kubernetes)
    elif [ -f /sys/fs/cgroup/memory.max ]; then
        CGROUP_LIMIT=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo "max")
        if [ "$CGROUP_LIMIT" != "max" ] && [ -n "$CGROUP_LIMIT" ]; then
            # Convert bytes to MB
            CGROUP_MB=$((CGROUP_LIMIT / 1024 / 1024))
            CGROUP_VER="v2"
        fi
    # Priority 3: Detect container cgroup v1 memory limit (older systems)
    elif [ -f /sys/fs/cgroup/memory/memory.limit_in_bytes ]; then
        CGROUP_LIMIT=$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || echo "0")
        # Check if it's not the "unlimited" value (very large number ~9 exabytes)
        if [ -n "$CGROUP_LIMIT" ] && [ "$CGROUP_LIMIT" -gt 0 ] && [ "$CGROUP_LIMIT" -lt 9223372036854771712 ]; then
            CGROUP_MB=$((CGROUP_LIMIT / 1024 / 1024))
            CGROUP_VER="v1"
        fi
    fi

    # Postgres shares this cgroup with Node and Redis, and Node's sync-time
    # spike lands exactly when postgres works hardest - tuning for the full
    # limit left no reserve when the OOM killer fired under sync load.
    # Reserve a quarter of the limit (at least 1GB) for Node and Redis and
    # tune postgres for the rest: 3/4 on containers >=4G, half at 2G.
    # PG_MAX_MEMORY overrides this split entirely.
    if [ -n "$CGROUP_MB" ]; then
        PG_RESERVE_MB=1024
        [ $((CGROUP_MB / 4)) -gt "$PG_RESERVE_MB" ] && PG_RESERVE_MB=$((CGROUP_MB / 4))
        PG_TUNE_MB=$((CGROUP_MB - PG_RESERVE_MB))
        # 0 or negative makes timescaledb-tune exit non-zero and silently skip
        # tuning, leaving a stale larger config in place - floor it instead.
        [ "$PG_TUNE_MB" -lt 256 ] && PG_TUNE_MB=256
        TUNE_MEMORY="${PG_TUNE_MB}MB"
        MEMORY_SOURCE="cgroup ${CGROUP_VER} limit ${CGROUP_MB}MB minus ${PG_RESERVE_MB}MB reserved for Node/Redis"
        log "PostgreSQL is tuned for the container limit minus a Node/Redis reserve. Set PG_MAX_MEMORY to override."
    fi

    if [ -n "$TUNE_MEMORY" ]; then
        log "Tuning PostgreSQL for $TUNE_MEMORY ($MEMORY_SOURCE)..."
        timescaledb-tune --pg-config="$PG_BIN/pg_config" \
            --conf-path="$PG_DATA/postgresql.conf" \
            --memory="$TUNE_MEMORY" \
            --yes --quiet 2>/dev/null || warn "timescaledb-tune failed (non-fatal)"
    else
        # No container limit detected - use host memory (default behavior)
        # This may over-allocate if container has mem_limit set but cgroup detection failed
        warn "No container memory limit detected - tuning for host memory"
        warn "If using mem_limit in compose, set PG_MAX_MEMORY to about three-quarters of it (e.g. PG_MAX_MEMORY=3GB for a 4g limit)"
        timescaledb-tune --pg-config="$PG_BIN/pg_config" \
            --conf-path="$PG_DATA/postgresql.conf" \
            --yes --quiet 2>/dev/null || warn "timescaledb-tune failed (non-fatal)"
    fi
fi

# =============================================================================
# Floor max_connections when the postgres memory budget affords it
# =============================================================================
# The Node/Redis reserve shrinks the budget timescaledb-tune sees, and its
# tuned max_connections can dip below the stock 100. At a 2GB+ postgres
# budget 100 backends are affordable, so restore the floor; smaller
# containers keep tune's value.
PG_BUDGET_MB=""
if [ -n "${PG_TUNE_MB:-}" ]; then
    PG_BUDGET_MB="$PG_TUNE_MB"
elif [ -n "${PG_MAX_MEMORY:-}" ]; then
    PG_MEM_NUM=$(printf '%s' "$PG_MAX_MEMORY" | grep -oE '[0-9]+' | head -1 || echo "")
    case "$PG_MAX_MEMORY" in
        *[Gg]*) [ -n "$PG_MEM_NUM" ] && PG_BUDGET_MB=$((PG_MEM_NUM * 1024)) ;;
        *) PG_BUDGET_MB="$PG_MEM_NUM" ;;
    esac
fi

if [ -n "$PG_BUDGET_MB" ] && [ "$PG_BUDGET_MB" -ge 2048 ] 2>/dev/null && [ -f "$PG_DATA/postgresql.conf" ]; then
    TUNED_MAX_CONN=$(grep -E "^max_connections\s*=" "$PG_DATA/postgresql.conf" | tail -1 | grep -oE '[0-9]+' | head -1 || echo "")
    if [ -n "$TUNED_MAX_CONN" ] && [ "$TUNED_MAX_CONN" -lt 100 ] 2>/dev/null; then
        log "Raising max_connections from $TUNED_MAX_CONN to 100 (postgres budget ${PG_BUDGET_MB}MB affords it)"
        sed -i "s/^max_connections\s*=.*/max_connections = 100/" "$PG_DATA/postgresql.conf" ||
            warn "Could not rewrite postgresql.conf (read-only?) - max_connections stays at $TUNED_MAX_CONN"
    fi
fi

# =============================================================================
# Configure database connection pool to match PostgreSQL max_connections
# =============================================================================
# After timescaledb-tune runs, read the configured max_connections and set
# DATABASE_POOL_MAX accordingly. This prevents pool exhaustion on high-memory
# systems while avoiding connection conflicts on low-memory systems.
PG_MAX_CONN=""

# Try to read max_connections from postgresql.conf
if [ -f "$PG_DATA/postgresql.conf" ]; then
    PG_MAX_CONN=$(grep -E "^max_connections\s*=" "$PG_DATA/postgresql.conf" 2>/dev/null | grep -oE '[0-9]+' | head -1 || echo "")
fi

# Reserve connections for superuser, maintenance, and replication
# - 3 for superuser reserved connections
# - 2 for maintenance/backup operations
# Both branches below treat "safe" as leaving this many connections free.
RESERVED_CONN=5

if [ -z "${DATABASE_POOL_MAX:-}" ]; then
    # Fallback: use a safe default if we couldn't read the config
    if [ -z "$PG_MAX_CONN" ] || [ "$PG_MAX_CONN" -eq 0 ] 2>/dev/null; then
        PG_MAX_CONN=100
        warn "Could not read max_connections from postgresql.conf, assuming $PG_MAX_CONN"
    fi

    POOL_MAX=$((PG_MAX_CONN - RESERVED_CONN))

    # Enforce minimum and maximum bounds
    if [ "$POOL_MAX" -lt 10 ]; then
        POOL_MAX=10
        warn "Calculated pool max too low, using minimum of $POOL_MAX"
    elif [ "$POOL_MAX" -gt 100 ]; then
        # Cap at 100 - more than enough for a single-user self-hosted app
        POOL_MAX=100
    fi

    export DATABASE_POOL_MAX="$POOL_MAX"
    log "Database pool configured: max=$POOL_MAX (PostgreSQL max_connections=$PG_MAX_CONN)"
else
    if [ -n "$PG_MAX_CONN" ] && [ "$DATABASE_POOL_MAX" -gt "$((PG_MAX_CONN - RESERVED_CONN))" ] 2>/dev/null; then
        warn "DATABASE_POOL_MAX=$DATABASE_POOL_MAX exceeds PostgreSQL max_connections=$PG_MAX_CONN minus $RESERVED_CONN reserved for superuser/maintenance - expect \"sorry, too many clients already\" errors under load"
    fi

    log "Using user-specified DATABASE_POOL_MAX=$DATABASE_POOL_MAX"
fi

# =============================================================================
# Ensure the TimescaleDB decompression cap is at its default (existing installs)
# =============================================================================
# Earlier releases forced this to 0 (unlimited) on every boot, which removed
# TimescaleDB's per-transaction memory guard from all runtime DML and let the
# session identity backfill OOM postgres. Rewrite those installs back to the
# default; migrations and imports grant themselves unlimited per-session
# (migrations) or per-transaction (imports).
if [ "$SETTINGS_FIT" = true ] && [ -f "$PG_DATA/postgresql.conf" ]; then
    if grep -q "^timescaledb\.max_tuples_decompressed_per_dml_transaction" "$PG_DATA/postgresql.conf"; then
        # Postgres applies the LAST occurrence in the file, so read that one -
        # a stale "= 0" below a newer "= 100000" is the case that needs repair.
        current_value=$(grep "^timescaledb\.max_tuples_decompressed_per_dml_transaction" "$PG_DATA/postgresql.conf" | grep -oE '[0-9]+' | tail -1)
        # Only rewrite the dangerous value. 0 means unlimited (the setting that
        # OOM-crashed postgres) and empty means malformed; an operator who
        # deliberately raised the cap to e.g. 1000000 keeps it.
        if [ "$current_value" = "0" ] || [ -z "$current_value" ]; then
            log "Updating timescaledb.max_tuples_decompressed_per_dml_transaction from ${current_value:-unset} to 100000..."
            # set -e is on and this runs as PID 1: a bind-mounted or :ro conf
            # makes sed fail, which would kill the container before postgres
            # ever starts. Warn and carry on instead.
            if ! sed -i "s/^timescaledb\.max_tuples_decompressed_per_dml_transaction.*/timescaledb.max_tuples_decompressed_per_dml_transaction = 100000/" "$PG_DATA/postgresql.conf"; then
                warn "Could not rewrite postgresql.conf (read-only?) - set timescaledb.max_tuples_decompressed_per_dml_transaction = 100000 manually"
            fi
        fi
    else
        log "Adding TimescaleDB decompression cap setting..."
        {
            echo ""
            echo "# Cap tuple decompression per DML transaction (TimescaleDB default)"
            echo "timescaledb.max_tuples_decompressed_per_dml_transaction = 100000"
        } >> "$PG_DATA/postgresql.conf" || warn "Could not append to postgresql.conf (read-only?)"
    fi
fi

# =============================================================================
# Ensure max_locks_per_transaction is set (for existing databases)
# =============================================================================
# This setting increases the lock table size for TimescaleDB hypertables.
# Default (64) is far too low - hypertables with 1000+ chunks need locks on each chunk + indexes.
# Without sufficient locks, queries fail with "out of shared memory" errors
# Memory cost: 4096 * max_connections * ~256 bytes = ~100MB at 100 connections (trivial)
if [ "$SETTINGS_FIT" = true ] && [ -f "$PG_DATA/postgresql.conf" ]; then
    if grep -q "^max_locks_per_transaction" "$PG_DATA/postgresql.conf"; then
        # Setting exists (uncommented) - update if below 4096. Postgres applies
        # the LAST occurrence in the file, so read that one.
        current_value=$(grep "^max_locks_per_transaction" "$PG_DATA/postgresql.conf" | grep -oE '[0-9]+' | tail -1)
        if [ -n "$current_value" ] && [ "$current_value" -lt 4096 ]; then
            log "Updating max_locks_per_transaction from $current_value to 4096..."
            if ! sed -i "s/^max_locks_per_transaction.*/max_locks_per_transaction = 4096/" "$PG_DATA/postgresql.conf"; then
                warn "Could not rewrite postgresql.conf (read-only?) - set max_locks_per_transaction = 4096 manually"
            fi
        fi
    elif ! grep -q "^max_locks_per_transaction" "$PG_DATA/postgresql.conf"; then
        # Setting doesn't exist or is commented out - add active setting
        log "Adding max_locks_per_transaction setting for TimescaleDB..."
        {
            echo ""
            echo "# Increase lock table size for TimescaleDB hypertables with many chunks"
            echo "max_locks_per_transaction = 4096"
        } >> "$PG_DATA/postgresql.conf" || warn "Could not append to postgresql.conf (read-only?)"
    fi
fi

# =============================================================================
# Link GeoIP database if exists
# =============================================================================
mkdir -p /app/data

if [ -f /data/tracearr/GeoLite2-City.mmdb ]; then
    ln -sf /data/tracearr/GeoLite2-City.mmdb /app/data/GeoLite2-City.mmdb
    log "GeoIP City database linked from /data/tracearr/"
elif [ -f /app/data/GeoLite2-City.mmdb ]; then
    log "Using bundled GeoIP City database"
else
    warn "GeoIP City database not found - geolocation features will be limited"
    warn "Place GeoLite2-City.mmdb in /data/tracearr/ for full functionality"
fi

if [ -f /data/tracearr/GeoLite2-ASN.mmdb ]; then
    ln -sf /data/tracearr/GeoLite2-ASN.mmdb /app/data/GeoLite2-ASN.mmdb
    log "GeoIP ASN database linked from /data/tracearr/"
elif [ -f /app/data/GeoLite2-ASN.mmdb ]; then
    log "Using bundled GeoIP ASN database"
else
    warn "GeoIP ASN database not found - geolocation features will be limited"
    warn "Place GeoLite2-ASN.mmdb in /data/tracearr/ for full functionality"
fi

# =============================================================================
# Start supervisord
# =============================================================================
log "Starting Tracearr services..."
log "  - PostgreSQL $(cat "$PG_DATA/PG_VERSION") with TimescaleDB"
log "  - Redis"
log "  - Tracearr application"
exec "$@"
