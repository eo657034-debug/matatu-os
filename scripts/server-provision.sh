#!/usr/bin/env bash
# First-time provisioning for the Matatu OS reference server (Ubuntu/Debian).
#
# Installs Node.js 22, corepack, Caddy, PostgreSQL, a firewall, swap and the API
# systemd unit; creates the service user, the database, the bundle directories,
# a Caddyfile rendered from deploy/Caddyfile.example, and a nightly backup job.
# Re-running is safe: it never overwrites an existing /etc/matatu-os/api.env and
# only fills placeholders that are still untouched.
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
SSH_PORT="${SSH_PORT:-22}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/matatu}"
BACKUP_REMOTE="${BACKUP_REMOTE:-}"
PG_VERSION="${PG_VERSION:-18}"
API_ENV="/etc/matatu-os/api.env"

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
apt-get install -y -qq curl ca-certificates gnupg lsb-release rsync openssl ufw unattended-upgrades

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

if ! command -v psql >/dev/null 2>&1 || ! systemctl is-active --quiet postgresql; then
  say "Installing PostgreSQL $PG_VERSION from the PGDG repository"
  install -d -m 0755 /usr/share/postgresql-common/pgdg
  curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
    -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
  CODENAME="$(. /etc/os-release && printf '%s' "${VERSION_CODENAME:-}")"
  printf 'deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt %s-pgdg main\n' "$CODENAME" \
    > /etc/apt/sources.list.d/pgdg.list
  apt-get update -qq
  apt-get install -y -qq "postgresql-$PG_VERSION" "postgresql-client-$PG_VERSION"
else
  say "PostgreSQL already installed and running"
fi
systemctl enable --now postgresql >/dev/null 2>&1 || true

say "Enabling automatic security updates"
printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' \
  > /etc/apt/apt.conf.d/20auto-upgrades
systemctl enable --now unattended-upgrades >/dev/null 2>&1 || true

say "Configuring swap"
if ! swapon --show --noheadings | grep -q .; then
  if [ ! -f /swapfile ]; then
    fallocate -l 2G /swapfile \
      || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
    chmod 600 /swapfile
    mkswap /swapfile >/dev/null
  fi
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
else
  say "Swap already active"
fi

say "Configuring the firewall"
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow "${SSH_PORT}/tcp" >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null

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
install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$BACKUP_DIR"
install -d -m 0755 -o caddy -g caddy /var/log/caddy

say "Preparing the database"
DB_PASSWORD=""
if ! runuser -u postgres -- psql -tAc "SELECT 1 FROM pg_roles WHERE rolname = 'matatu_api'" | grep -q 1; then
  DB_PASSWORD="$(openssl rand -hex 24)"
  runuser -u postgres -- psql -v ON_ERROR_STOP=1 \
    -c "CREATE ROLE matatu_api LOGIN PASSWORD '$DB_PASSWORD'" >/dev/null
fi
if ! runuser -u postgres -- psql -tAc "SELECT 1 FROM pg_database WHERE datname = 'matatu_os'" | grep -q 1; then
  runuser -u postgres -- createdb -O matatu_api matatu_os
fi

say "Installing the API environment file"
API_ENV_CREATED=0
if [ ! -f "$API_ENV" ]; then
  install -m 0640 -o root -g "$SERVICE_USER" \
    "$REPO_ROOT/deploy/env.production.example" "$API_ENV"
  API_ENV_CREATED=1
fi
chown "root:$SERVICE_USER" "$API_ENV"
chmod 0640 "$API_ENV"

# Fill only values the operator has not already replaced. Secrets never touch
# the terminal or the repository; they stay inside the 0640 api.env file.
say "Generating untouched secrets and wiring the database"
set_env_value() {
  local key="$1" value="$2"
  if grep -qE "^${key}=.*REPLACE_" "$API_ENV"; then
    sed -i "s|^${key}=.*|${key}=${value}|" "$API_ENV"
  fi
}
set_env_value JWT_SECRET "$(openssl rand -base64 48 | tr -d '\n')"
set_env_value FIELD_ENCRYPTION_KEY "$(openssl rand -hex 32)"
set_env_value METRICS_TOKEN "$(openssl rand -hex 32)"

if [ -n "$DB_PASSWORD" ] && grep -qE '^DATABASE_URL=.*REPLACE_' "$API_ENV"; then
  sed -i "s|^DATABASE_URL=.*|DATABASE_URL=postgresql://matatu_api:${DB_PASSWORD}@127.0.0.1:5432/matatu_os?schema=public|" "$API_ENV"
fi
if grep -qE '^SUBSCRIPTION_CALLBACK_TOKEN=$' "$API_ENV"; then
  sed -i "s|^SUBSCRIPTION_CALLBACK_TOKEN=.*|SUBSCRIPTION_CALLBACK_TOKEN=$(openssl rand -base64 32 | tr -d '\n')|" "$API_ENV"
fi

say "Installing the nightly backup job"
touch /var/log/matatu-backup.log
chown "$SERVICE_USER":"$SERVICE_USER" /var/log/matatu-backup.log
chmod 0640 /var/log/matatu-backup.log
backup_cmd="set -a; . $API_ENV; set +a; BACKUP_DIR=$BACKUP_DIR $APP_ROOT/scripts/backup-db.sh >> /var/log/matatu-backup.log 2>&1"
if [ -n "$BACKUP_REMOTE" ]; then
  backup_cmd="$backup_cmd; rsync -a --delete $BACKUP_DIR/ $BACKUP_REMOTE"
fi
{
  echo "SHELL=/bin/bash"
  echo "15 2 * * * $SERVICE_USER bash -c '$backup_cmd'"
} > /etc/cron.d/matatu-backup
chmod 0644 /etc/cron.d/matatu-backup
cat > /etc/logrotate.d/matatu-backup <<'EOF'
/var/log/matatu-backup.log {
  weekly
  rotate 8
  compress
  missingok
  notifempty
  copytruncate
}
EOF
chmod 0644 /etc/logrotate.d/matatu-backup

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

if [ "$API_ENV_CREATED" -eq 1 ] || grep -q 'REPLACE_' "$API_ENV"; then
  echo
  echo "The API was not started: $API_ENV still has placeholder values."
  echo "Fill in WEB_ORIGIN, ADDITIONAL_WEB_ORIGINS, PUBLIC_API_BASE_URL and the"
  echo "MPESA_* set (see docs/server-deploy.md), then run:"
  echo "  sudo bash scripts/deploy.sh --migrate"
else
  systemctl restart matatu-api || true
fi

if ! pg_isready -q; then
  echo "PostgreSQL is not answering on the local socket: check journalctl -u postgresql" >&2
fi

cat <<EOF

Provisioning complete.

Hosts:   admin=$ADMIN_HOST creator=$CREATOR_HOST driver=$DRIVER_HOST
         ride=$RIDE_HOST api=$API_HOST
Secrets: JWT_SECRET, FIELD_ENCRYPTION_KEY, METRICS_TOKEN and the database
         password were generated into $API_ENV (mode 0640). Store a copy of
         FIELD_ENCRYPTION_KEY somewhere safe: encrypted phone numbers and TOTP
         secrets cannot be read without it. If you are importing an existing
         database, replace FIELD_ENCRYPTION_KEY with that deployment's key
         BEFORE restoring the dump.
Backups: nightly at 02:15 to $BACKUP_DIR (log: /var/log/matatu-backup.log),
         retained 14 days${BACKUP_REMOTE:+ and synced to $BACKUP_REMOTE}.
Firewall: only ports $SSH_PORT (SSH), 80 and 443 are open; PostgreSQL stays on
         loopback.

Next:
  1. Point DNS for every host above at this server; Caddy retries certificates
     until it succeeds.
  2. Finish /etc/matatu-os/api.env (origins, PUBLIC_API_BASE_URL, MPESA_*).
  3. Deploy releases with: sudo bash scripts/deploy.sh --migrate
EOF
