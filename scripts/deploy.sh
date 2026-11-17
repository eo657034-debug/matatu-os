#!/usr/bin/env bash
# Build and publish a Matatu OS release on the reference server, in one command.
#
# Usage, on the server, from the repository checkout:
#   sudo bash scripts/deploy.sh                 # build + publish + restart
#   sudo bash scripts/deploy.sh --migrate       # back up, then apply migrations
#   sudo bash scripts/deploy.sh --pull          # git pull --ff-only first
#   sudo bash scripts/deploy.sh --no-backup     # skip the pre-migration backup
#   bash scripts/deploy.sh --dry-run            # print the steps, change nothing
#
# A failed API health check rolls the API build back to the previous release
# automatically. A --migrate deploy takes a database backup first and aborts if
# the backup fails; migrations themselves are never rolled back automatically.
set -euo pipefail

DRY_RUN=0
MIGRATE=0
PULL=0
NO_BACKUP=0

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --migrate) MIGRATE=1 ;;
    --pull) PULL=1 ;;
    --no-backup) NO_BACKUP=1 ;;
    -h|--help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 1 ;;
  esac
done

say() { printf '\n==> %s\n' "$*"; }
run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] %s\n' "$*"
    return 0
  fi
  "$@"
}

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SITE_ENV="${SITE_ENV:-/etc/matatu-os/site.env}"
API_ENV="${API_ENV:-/etc/matatu-os/api.env}"

if [ ! -f "$SITE_ENV" ] && [ -f "$REPO_ROOT/deploy/site.env" ]; then
  SITE_ENV="$REPO_ROOT/deploy/site.env"
fi
if [ ! -f "$SITE_ENV" ]; then
  echo "Missing $SITE_ENV. Run scripts/server-provision.sh first." >&2
  exit 1
fi
if [ "$DRY_RUN" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
  echo "Run this script with sudo: sudo bash scripts/deploy.sh" >&2
  exit 1
fi
if [ "$DRY_RUN" -eq 0 ]; then
  if [ ! -f "$API_ENV" ]; then
    echo "Missing $API_ENV. Run scripts/server-provision.sh first." >&2
    exit 1
  fi
  if grep -q 'REPLACE_' "$API_ENV"; then
    echo "$API_ENV still contains placeholder values. Fill it in before deploying." >&2
    exit 1
  fi
fi

set -a
# shellcheck disable=SC1090
. "$SITE_ENV"
set +a

: "${ADMIN_HOST:?set ADMIN_HOST in $SITE_ENV}"
: "${CREATOR_HOST:?set CREATOR_HOST in $SITE_ENV}"
: "${DRIVER_HOST:?set DRIVER_HOST in $SITE_ENV}"
: "${RIDE_HOST:?set RIDE_HOST in $SITE_ENV}"
: "${API_HOST:?set API_HOST in $SITE_ENV}"
APP_ROOT="${APP_ROOT:-/srv/matatu-os}"
API_URL="${VITE_API_URL:-https://$API_HOST}"

cd "$REPO_ROOT"

if [ "$PULL" -eq 1 ]; then
  say "Updating the checkout"
  run git pull --ff-only
fi

say "Installing dependencies"
run corepack pnpm install --frozen-lockfile

say "Generating the Prisma client"
run corepack pnpm db:generate

# The apps and the API import these packages through their dist entry points,
# so a fresh checkout must compile them before any bundle or API build.
say "Building shared workspace packages"
run corepack pnpm --filter @matatu/shared-types build
run corepack pnpm --filter @matatu/api-client build
run corepack pnpm --filter @matatu/maps build

say "Building the four web bundles (API URL: $API_URL)"
if [ "$DRY_RUN" -eq 1 ]; then
  printf '[dry-run] VITE_API_URL=%s corepack pnpm release:build\n' "$API_URL"
else
  VITE_API_URL="$API_URL" corepack pnpm release:build
fi

say "Building the API"
if [ -d backend/dist ]; then
  run rm -rf backend/dist.prev
  run cp -a backend/dist backend/dist.prev
fi
run corepack pnpm --filter @matatu/api build

say "Publishing bundles to $APP_ROOT/apps"
for app in admin creator driver passenger; do
  target="$APP_ROOT/apps/$app"
  run install -d -m 0755 "$target"
  run rm -rf "$target/dist.new"
  run install -d -m 0755 "$target/dist.new"
  run cp -a "$REPO_ROOT/release/$app/." "$target/dist.new/"
  run rm -rf "$target/dist.prev"
  if [ -d "$target/dist" ]; then
    run mv "$target/dist" "$target/dist.prev"
  fi
  run mv "$target/dist.new" "$target/dist"
  if [ "$DRY_RUN" -eq 0 ]; then
    echo "Published $app -> $target/dist"
  fi
done

if [ -f "$API_ENV" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$API_ENV"
  set +a
fi

BACKUP_DIR="${BACKUP_DIR:-/var/backups/matatu}"
DB_DUMPED=0

if [ "$MIGRATE" -eq 1 ]; then
  if [ "$NO_BACKUP" -eq 1 ]; then
    echo "WARNING: --no-backup given; migrations will run without a fresh database backup." >&2
  else
    say "Backing up the database before migrations"
    if [ "$DRY_RUN" -eq 1 ]; then
      printf '[dry-run] BACKUP_DIR=%s runuser -u %s -- %s/scripts/backup-db.sh\n' \
        "$BACKUP_DIR" "${SERVICE_USER:-matatu}" "$REPO_ROOT"
    else
      install -d -m 0700 -o "${SERVICE_USER:-matatu}" -g "${SERVICE_USER:-matatu}" "$BACKUP_DIR"
      runuser -u "${SERVICE_USER:-matatu}" -- \
        env DATABASE_URL="${DATABASE_URL:?DATABASE_URL must be set in $API_ENV}" \
        BACKUP_DIR="$BACKUP_DIR" \
        "$REPO_ROOT/scripts/backup-db.sh"
    fi
    DB_DUMPED=1
  fi
  say "Applying database migrations"
  run corepack pnpm db:deploy
elif [ "$DRY_RUN" -eq 0 ]; then
  say "Checking migration status (read-only)"
  if ! corepack pnpm exec prisma migrate status --schema prisma/schema.prisma; then
    echo "Migrations look pending. Take a backup, then re-run with --migrate." >&2
  fi
fi

say "Restarting the API"
run systemctl restart matatu-api

if [ "$DRY_RUN" -eq 1 ]; then
  printf '[dry-run] poll http://127.0.0.1:%s/api/v1/health/ready for 60s, roll backend/dist back if it never answers\n' "${PORT:-8080}"
fi

if [ "$DRY_RUN" -eq 0 ]; then
  API_PORT="${PORT:-8080}"
  READY=0
  for _ in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:$API_PORT/api/v1/health/ready" >/dev/null 2>&1; then
      READY=1
      break
    fi
    sleep 2
  done
  if [ "$READY" -ne 1 ]; then
    echo >&2
    echo "The API did not become ready within 60 seconds. Recent log:" >&2
    journalctl -u matatu-api -n 40 --no-pager >&2 || true
    if [ -d backend/dist.prev ]; then
      rm -rf backend/dist
      mv backend/dist.prev backend/dist
      systemctl restart matatu-api || true
      echo "Rolled the API back to the previous build. Web bundles stay on this release." >&2
    fi
    exit 1
  fi
  echo "API ready at http://127.0.0.1:$API_PORT"
fi

if [ "$DRY_RUN" -eq 1 ] || [ -f /etc/caddy/Caddyfile ]; then
  say "Validating and reloading Caddy"
  run caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  run systemctl reload-or-restart caddy
else
  echo "No /etc/caddy/Caddyfile yet: run scripts/server-provision.sh once." >&2
fi

cat <<EOF

Deploy complete.
  Admin     https://$ADMIN_HOST
  Creator   https://$CREATOR_HOST
  Driver    https://$DRIVER_HOST
  Passenger https://$RIDE_HOST
  API       https://$API_HOST/api/v1/health/ready

Previous API build kept at backend/dist.prev; previous bundles at
$APP_ROOT/apps/<app>/dist.prev.
EOF

if [ "$MIGRATE" -eq 1 ]; then
  if [ "$DB_DUMPED" -eq 1 ]; then
    echo "Database dumped to $BACKUP_DIR before migrations."
  else
    echo "Migrations ran without a fresh database dump (--no-backup)." >&2
  fi
  echo "Migrations are never rolled back automatically: restore with scripts/restore-db.sh."
fi
