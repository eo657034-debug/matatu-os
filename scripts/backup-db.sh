#!/usr/bin/env bash
# Nightly logical backup for Matatu OS.
# Usage: DATABASE_URL=postgresql://... BACKUP_DIR=/backups ./scripts/backup-db.sh
# The URL is never printed. The encryption key is not included: back it up
# separately, or encrypted phone numbers and TOTP secrets are unrecoverable.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must be set}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"

# Prisma accepts ?schema=public; libpq rejects it. Drop only that parameter so
# sslmode and any other libpq options survive.
strip_prisma_query() {
  local url="$1" base="${1%%\?*}" query out="" param
  [ "$base" = "$url" ] && { printf '%s' "$url"; return; }
  query="${url#*\?}"
  local IFS='&'
  for param in $query; do
    case "$param" in schema=*) continue ;; esac
    out="${out:+$out&}$param"
  done
  if [ -n "$out" ]; then printf '%s?%s' "$base" "$out"; else printf '%s' "$base"; fi
}
PG_URL="$(strip_prisma_query "$DATABASE_URL")"

mkdir -p "$BACKUP_DIR"
umask 077

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
target="$BACKUP_DIR/matatu-$stamp.dump"

pg_dump --format=custom --no-owner --no-privileges --file="$target" "$PG_URL"
sha256sum "$target" > "$target.sha256"

# Remove only backups this script created and only after they age out.
find "$BACKUP_DIR" -maxdepth 1 -type f \
  \( -name 'matatu-*.dump' -o -name 'matatu-*.dump.sha256' \) \
  -mtime "+$RETENTION_DAYS" -delete

echo "backup written: $target"
