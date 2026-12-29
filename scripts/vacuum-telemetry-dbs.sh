#!/usr/bin/env bash
# One-off maintenance: shrink telemetry SQLite files after retention deletes.
# For each DB: stop its writer, VACUUM, restart, verify. Sequential, so each service is down only for its own VACUUM.
set -u
cd "$(dirname "$0")/.." || exit 1
log() { echo "[$(date -u +%FT%TZ)] $*"; }
run_one() {
  local db="$1" app="$2"
  local file="db/$db.db"
  local size_kb free_kb
  size_kb=$(du -k "$file" | cut -f1); free_kb=$(df -k --output=avail . | tail -1)
  if [ "$free_kb" -lt $((size_kb + 2000000)) ]; then log "SKIP $db: free ${free_kb}KB < size ${size_kb}KB + 2GB margin"; return; fi
  log "$db: before ${size_kb}KB; stopping $app"
  pm2 stop "$app" >/dev/null 2>&1
  sleep 3
  if sqlite3 "$file" "PRAGMA busy_timeout=60000; PRAGMA wal_checkpoint(TRUNCATE); VACUUM;" ; then log "$db: VACUUM ok"; else log "$db: VACUUM FAILED"; fi
  pm2 start "$app" >/dev/null 2>&1
  log "$db: after $(du -k "$file" | cut -f1)KB; $app restarted ($(pm2 jlist | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).find(p=>p.name===process.argv[1]);console.log(a?a.pm2_env.status:"missing")})' "$app"))"
}
run_one mobile mobile-telemetry
run_one ocpp   ocpp-collector
run_one vercel vercel-drain
log "done; free: $(df -h --output=avail . | tail -1)"
