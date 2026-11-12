#!/usr/bin/env bash
# Restore a Matatu OS logical backup into the database named by DATABASE_URL.
# DESTRUCTIVE: pg_restore --clean drops and recreates the objects in the target.
# Restore into a disposable database first and verify before touching staging or
# production. Usage:
#   DATABASE_URL=postgresql://.../matatu_restore ./scripts/restore-db.sh matatu-YYYYmmddTHHMMSSZ.dump --yes
set -euo pipefail

if [ "$#" -lt 2 ] || [ "$2" != "--yes" ]; then
  echo "usage: restore-db.sh <backup.dump> --yes" >&2
  echo "refusing to run without the explicit --yes confirmation" >&2
  exit 2
fi

file="$1"
: "${DATABASE_URL:?DATABASE_URL must be set}"
[ -f "$file" ] || { echo "backup not found: $file" >&2; exit 1; }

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

if [ -f "$file.sha256" ]; then
  sha256sum --check "$file.sha256"
fi

pg_restore --clean --if-exists --no-owner --no-privileges --exit-on-error \
  --dbname="$PG_URL" "$file"

echo "restore complete; apply any newer migrations with: corepack pnpm db:deploy"
