#!/usr/bin/env bash
# First-time provisioning for the Matatu OS reference server (Ubuntu/Debian).
#
# Installs Node.js 22, corepack, Caddy, the API systemd unit, the service user,
# the bundle directories and a Caddyfile rendered from deploy/Caddyfile.example.
# Re-running is safe: it never overwrites an existing /etc/matatu-os/api.env.
#
# Usage, on the server, from a clone of this repository:
#   sudo bash scripts/server-provision.sh
#
# Settings come from /etc/matatu-os/site.env (falling back to deploy/site.env).
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this script with sudo: sudo bash scripts/server-provision.sh" >&2
  exit 1
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SITE_ENV="${SITE_ENV:-/etc/matatu-os/site.env}"

say() { printf '\n==> %s\n' "$*"; }

if [ ! -f "$SITE_ENV" ] && [ -f "$REPO_ROOT/deploy/site.env" ]; then
  SITE_ENV="$REPO_ROOT/deploy/site.env"
fi
if [ ! -f "$SITE_ENV" ]; then
  echo "Missing $SITE_ENV." >&2
  echo "Create it from deploy/site.env.example, fill in the hostnames, then re-run." >&2
  exit 1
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
: "${ACME_EMAIL:?set ACME_EMAIL in $SITE_ENV}"
APP_ROOT="${APP_ROOT:-/srv/matatu-os}"
SERVICE_USER="${SERVICE_USER:-matatu}"

for host in "$ADMIN_HOST" "$CREATOR_HOST" "$DRIVER_HOST" "$RIDE_HOST" "$API_HOST"; do
  if ! printf '%s' "$host" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$'; then
    echo "Not a bare hostname: $host" >&2
    exit 1
  fi
done
case "$ADMIN_HOST $CREATOR_HOST $DRIVER_HOST $RIDE_HOST $API_HOST" in
  *example.com*)
    echo "Replace the example.com hostnames in $SITE_ENV with real domains first." >&2
    exit 1
    ;;
esac

export DEBIAN_FRONTEND=noninteractive

say "Installing base packages"
apt-get update -qq
apt-get install -y -qq curl ca-certificates gnupg rsync

NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if [ "$NODE_MAJOR" -ge 20 ]; then
    NEED_NODE=0
  fi
fi
if [ "$NEED_NODE" -eq 1 ]; then
  say "Installing Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -qq nodejs
else
  say "Node.js $(node -v) already installed"
fi
corepack enable

if ! command -v caddy >/dev/null 2>&1; then
  say "Installing Caddy from the official repository"
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key \
    | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt \
    > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq
  apt-get install -y -qq caddy
else
  say "Caddy $(caddy version | cut -d' ' -f1) already installed"
fi

if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  say "Creating service user $SERVICE_USER"
  useradd --system --home-dir "$APP_ROOT" --shell /usr/sbin/nologin "$SERVICE_USER"
fi

say "Creating directories"
install -d -m 0755 -o root -g root "$APP_ROOT/apps"
for app in admin creator driver passenger; do
  install -d -m 0755 -o root -g root "$APP_ROOT/apps/$app"
done
install -d -m 0755 -o root -g root /etc/matatu-os
install -d -m 0755 -o caddy -g caddy /var/log/caddy

say "Installing the API environment file"
API_ENV_CREATED=0
if [ ! -f /etc/matatu-os/api.env ]; then
  install -m 0640 -o root -g "$SERVICE_USER" \
    "$REPO_ROOT/deploy/env.production.example" /etc/matatu-os/api.env
  API_ENV_CREATED=1
fi
chown "root:$SERVICE_USER" /etc/matatu-os/api.env
chmod 0640 /etc/matatu-os/api.env

say "Rendering the Caddyfile"
RENDERED_CADDYFILE="$(mktemp)"
sed \
  -e "s|ops@example.com|$ACME_EMAIL|g" \
  -e "s|api\.example\.com|$API_HOST|g" \
  -e "s|admin\.example\.com|$ADMIN_HOST|g" \
  -e "s|creator\.example\.com|$CREATOR_HOST|g" \
  -e "s|driver\.example\.com|$DRIVER_HOST|g" \
  -e "s|ride\.example\.com|$RIDE_HOST|g" \
  "$REPO_ROOT/deploy/Caddyfile.example" > "$RENDERED_CADDYFILE"
caddy validate --config "$RENDERED_CADDYFILE" --adapter caddyfile >/dev/null
install -m 0644 -o root -g root "$RENDERED_CADDYFILE" /etc/caddy/Caddyfile
rm -f "$RENDERED_CADDYFILE"

say "Installing the API service"
install -m 0644 -o root -g root "$REPO_ROOT/deploy/matatu-api.service" /etc/systemd/system/matatu-api.service
systemctl daemon-reload
systemctl enable caddy matatu-api >/dev/null

say "Starting Caddy"
if ! systemctl restart caddy; then
  echo "Caddy did not start. Inspect: journalctl -u caddy -n 50 --no-pager" >&2
fi

if [ "$API_ENV_CREATED" -eq 1 ] || grep -q 'REPLACE_' /etc/matatu-os/api.env; then
  echo
  echo "The API was not started: /etc/matatu-os/api.env still has placeholder values."
  echo "Fill in DATABASE_URL, JWT_SECRET, FIELD_ENCRYPTION_KEY, MFA_REQUIRED_ROLES,"
  echo "METRICS_TOKEN, the WEB_ORIGIN entries and PUBLIC_API_BASE_URL, then run:"
  echo "  sudo bash scripts/deploy.sh --migrate"
else
  systemctl restart matatu-api || true
fi

cat <<EOF

Provisioning complete.

Hosts:   admin=$ADMIN_HOST creator=$CREATOR_HOST driver=$DRIVER_HOST
         ride=$RIDE_HOST api=$API_HOST
Next:
  1. Point DNS for every host above at this server; Caddy retries certificates
     until it succeeds.
  2. Fill /etc/matatu-os/api.env and keep it mode 0600 (never commit it).
  3. Deploy releases with: sudo bash scripts/deploy.sh --migrate
EOF
