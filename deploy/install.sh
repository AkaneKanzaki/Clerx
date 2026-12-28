#!/usr/bin/env bash
# Install or update Clerx on a Debian server. Run as root:
#   bash deploy/install.sh --origin http://192.168.1.10:8080
set -Eeuo pipefail
umask 022

ROOT_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="/opt/clerx"
DATA_DIR="/var/lib/clerx"
CONFIG_DIR="/etc/clerx"
WEB_ENV="$CONFIG_DIR/web.env"
DATA_ENV="$CONFIG_DIR/data-service.env"
ORIGIN="${CLERX_ORIGIN:-}"

log() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: sudo bash deploy/install.sh [options]

Options:
  --origin URL          Exact address teammates will use, e.g. http://192.168.1.10:8080
  --help                Show this help

Clerx has no login. Run it only on a trusted network or behind a VPN.
EOF
}

while (($#)); do
  case "$1" in
    --origin) [[ $# -ge 2 ]] || die "--origin needs a URL"; ORIGIN="$2"; shift 2 ;;
    --help|-h) usage; exit 0 ;;
    *) die "Unknown option: $1 (use --help)" ;;
  esac
done

[[ $EUID -eq 0 ]] || die "Run this installer as root: sudo bash deploy/install.sh"
[[ -f /etc/os-release ]] || die "Cannot identify this operating system"
# shellcheck disable=SC1091
. /etc/os-release
[[ "${ID:-}" == "debian" ]] || die "This installer targets Debian; detected ${ID:-unknown}"
[[ -f "$ROOT_SRC/web/package.json" && -f "$ROOT_SRC/data-service/package.json" ]] || die "Run this script from the Clerx project"

log "Installing base packages"
apt-get update
apt-get install -y ca-certificates curl git caddy

if ! command -v node >/dev/null 2>&1 || [[ "$(node -p "process.versions.node.split('.')[0]")" -lt 24 ]]; then
  log "Installing Node.js 24 from NodeSource"
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
fi
[[ "$(node -p "process.versions.node.split('.')[0]")" -ge 24 ]] || die "Node.js 24 or newer is required"
command -v npm >/dev/null 2>&1 || die "npm was not installed"

log "Creating the Clerx service account and directories"
id -u clerx >/dev/null 2>&1 || useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin clerx
install -d -m 750 -o clerx -g clerx "$DATA_DIR"
install -d -m 750 -o root -g clerx "$CONFIG_DIR"
install -d -m 750 -o root -g clerx "$ROOT"

if [[ -f /etc/systemd/system/clerx-web.service || -f /etc/systemd/system/clerx-data.service ]]; then
  log "Stopping running Clerx services for the update"
  systemctl stop clerx-web.service clerx-data.service 2>/dev/null || true
fi

if [[ "$ROOT_SRC" != "$ROOT" ]]; then
  log "Copying source from $ROOT_SRC to $ROOT"
  tar -C "$ROOT_SRC" \
    --exclude=node_modules --exclude=target --exclude=dist --exclude=.astro \
    --exclude=.git --exclude=data --exclude=data-e2e \
    --exclude='*.duckdb' --exclude='*.duckdb.wal' --exclude='*.log' \
    --exclude=.env --exclude=.env.local --exclude=.env.development --exclude=.env.production \
    -cf - . | tar -C "$ROOT" -xf -
fi
chown -R root:clerx "$ROOT"
chmod -R u=rwX,g=rX,o= "$ROOT"

log "Installing Node dependencies (this can take several minutes on an HDD)"
rm -rf "$ROOT/web/node_modules" "$ROOT/data-service/node_modules" "$ROOT/packages/shared/node_modules"
npm ci --prefix "$ROOT/packages/shared" --no-audit --no-fund
npm ci --prefix "$ROOT/web" --no-audit --no-fund
npm ci --prefix "$ROOT/data-service" --no-audit --no-fund

log "Configuring service environment"
[[ -f "$WEB_ENV" ]] || cp "$ROOT/web/.env.example" "$WEB_ENV"
[[ -f "$DATA_ENV" ]] || cp "$ROOT/data-service/.env.example" "$DATA_ENV"

if [[ -z "$ORIGIN" ]]; then
  ORIGIN="$(sed -n 's/^APP_ORIGIN=//p' "$DATA_ENV" | head -n1)"
fi
if [[ -z "$ORIGIN" ]]; then
  DETECTED_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  DEFAULT_ORIGIN="http://${DETECTED_IP:-127.0.0.1}:8080"
  if [[ -t 0 ]]; then
    read -r -p "Address teammates will use [$DEFAULT_ORIGIN]: " ANSWER
    ORIGIN="${ANSWER:-$DEFAULT_ORIGIN}"
  else
    die "Pass --origin with the exact address teammates will use (for example --origin http://192.168.1.10:8080)"
  fi
fi
[[ "$ORIGIN" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || die "Invalid --origin: $ORIGIN (use an http(s) origin without a path)"
if grep -q '^APP_ORIGIN=' "$DATA_ENV"; then
  sed -i "s|^APP_ORIGIN=.*|APP_ORIGIN=$ORIGIN|" "$DATA_ENV"
else
  printf '\nAPP_ORIGIN=%s\n' "$ORIGIN" >> "$DATA_ENV"
fi
if grep -q '^DATA_DIR=' "$DATA_ENV"; then
  sed -i "s|^DATA_DIR=.*|DATA_DIR=$DATA_DIR|" "$DATA_ENV"
else
  printf 'DATA_DIR=%s\n' "$DATA_DIR" >> "$DATA_ENV"
fi

chown root:clerx "$WEB_ENV" "$DATA_ENV"
chmod 640 "$WEB_ENV" "$DATA_ENV"

log "Building the web application"
(
  cd "$ROOT/web"
  set -a
  # shellcheck disable=SC1090
  . "$WEB_ENV"
  set +a
  NODE_OPTIONS=--max-old-space-size=768 npm run build
)

log "Installing systemd units"
install -m 644 "$ROOT/deploy/systemd/clerx-data.service" "$ROOT/deploy/systemd/clerx-web.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable clerx-data.service clerx-web.service >/dev/null

log "Starting Clerx services"
systemctl restart clerx-data.service
for _ in $(seq 1 30); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4000/health || true)"
  [[ "$CODE" == "200" ]] && break
  sleep 1
done
[[ "$CODE" == "200" ]] || {
  journalctl -u clerx-data.service -n 80 --no-pager || true
  die "The data service did not become ready on 127.0.0.1:4000"
}
systemctl restart clerx-web.service
for _ in $(seq 1 30); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/dashboard.web || true)"
  [[ "$CODE" == "200" ]] && break
  sleep 1
done
[[ "$CODE" == "200" ]] || {
  journalctl -u clerx-web.service -n 80 --no-pager || true
  die "The web service did not become ready on 127.0.0.1:3000"
}

log "Configuring Caddy"
install -m 644 "$ROOT/deploy/Caddyfile" /etc/caddy/clerx.caddy
CADDYFILE="/etc/caddy/Caddyfile"
CADDY_BACKUP=""
CADDY_EXISTED=0
[[ -e "$CADDYFILE" ]] && CADDY_EXISTED=1
if [[ ! -s "$CADDYFILE" ]] || ! grep -q '[^[:space:]#]' "$CADDYFILE"; then
  printf 'import /etc/caddy/clerx.caddy\n' > "$CADDYFILE"
elif ! grep -Eq '^[[:space:]]*import[[:space:]]+/etc/caddy/clerx\.caddy' "$CADDYFILE"; then
  CADDY_BACKUP="$CADDYFILE.bak.$(date +%Y%m%d%H%M%S)"
  cp -a "$CADDYFILE" "$CADDY_BACKUP"
  printf '\n# Clerx\nimport /etc/caddy/clerx.caddy\n' >> "$CADDYFILE"
fi
if ! caddy validate --config "$CADDYFILE" --adapter caddyfile; then
  if [[ -n "$CADDY_BACKUP" ]]; then
    cp -a "$CADDY_BACKUP" "$CADDYFILE"
    printf '\nRestored the previous Caddyfile from %s\n' "$CADDY_BACKUP" >&2
  elif [[ "$CADDY_EXISTED" -eq 0 ]]; then
    rm -f "$CADDYFILE"
  fi
  die "Caddy configuration is invalid; port 8080 may already be used by another site."
fi
systemctl enable caddy.service >/dev/null
systemctl restart caddy.service
sleep 1
systemctl is-active --quiet caddy.service || {
  journalctl -u caddy.service -n 80 --no-pager || true
  die "Caddy failed to start"
}

cat <<EOF

Clerx is installed.

  URL: $ORIGIN

There is no login: every device that can reach this port has full access.
Keep ports 3000 and 4000 closed to the network; only port 8080 is public.
Use a trusted LAN, firewall, or VPN. If UFW is enabled, allow 8080 from the
team subnet, for example:
  ufw allow from 192.168.1.0/24 to any port 8080 proto tcp

Back up $DATA_DIR; local backups do not protect against disk failure.
EOF
