#!/usr/bin/env bash
# ============================================================
#  EA Migrate — MT5 bridge installer for Ubuntu
#
#  Installs bridge.py + scalper_daemon.py on a fresh Ubuntu server.
#  On Ubuntu the MetaTrader 5 terminal runs under Wine and is reached
#  through mt5linux on localhost:8001 (container name: mt5).
#
#  Usage:
#     curl -fsSL https://eamigratepro.vercel.app/bridge/setup-ubuntu.sh -o setup-ubuntu.sh
#     sudo bash setup-ubuntu.sh                       # bridge only
#     sudo bash setup-ubuntu.sh --with-mt5-docker     # also install Docker + MT5 container
#     sudo bash setup-ubuntu.sh --with-mt5-docker --with-caddy   # also HTTPS reverse proxy
#
#  Optional environment variables:
#     MT5_BRIDGE_KEY   shared key (default: my_secret_bridge_key_2026)
#     MT5_CONTAINER    MT5 Docker container name (default: mt5)
#     BRIDGE_DIR       install folder (default: /opt/ea-migrate-bridge)
#     BRIDGE_SOURCE_URL  where bridge.py lives
#                        (default: https://eamigratepro.vercel.app/bridge)
# ============================================================
set -euo pipefail

BRIDGE_DIR="${BRIDGE_DIR:-/opt/ea-migrate-bridge}"
BRIDGE_KEY="${MT5_BRIDGE_KEY:-my_secret_bridge_key_2026}"
MT5_CONTAINER="${MT5_CONTAINER:-mt5}"
BRIDGE_SOURCE_URL="${BRIDGE_SOURCE_URL:-https://eamigratepro.vercel.app/bridge}"
BRIDGE_PORT="${BRIDGE_PORT:-8000}"
# gmag11/metatrader5_vnc 2.4 (Dec 2026) runs MT5 under Wine and starts the
# mt5linux RPyC server on port 8001. It pins mt5linux 0.1.9 + rpyc 5.0.1, so
# the Linux client below uses the same two versions (mt5linux 1.x broke the
# server protocol).
MT5_IMAGE="${MT5_IMAGE:-gmag11/metatrader5_vnc:2.4}"
MT5_VNC_USER="${MT5_VNC_USER:-admin}"
WITH_MT5_DOCKER=0
WITH_CADDY=0

for arg in "$@"; do
  case "$arg" in
    --with-mt5-docker) WITH_MT5_DOCKER=1 ;;
    --with-caddy)      WITH_CADDY=1 ;;
    -h|--help)
      sed -n '2,25p' "$0"
      exit 0
      ;;
    *) echo "Unknown option: $arg (try --help)"; exit 1 ;;
  esac
done

if [ "${EUID}" -ne 0 ]; then
  echo "Run this script with sudo:  sudo bash $0 $*"
  exit 1
fi

say() { echo; echo "==> $*"; }

# Install xdotool inside the MT5 container as root, so bridge.py and
# scalper_daemon.py can dismiss blocking MT5 dialogs. The container image's
# WineHQ apt source can fail during apt-get update (broken GPG key), so the
# update exit code is ignored and success is judged only by `command -v xdotool`.
# The script must never stop because of this step.
install_xdotool_in_container() {
  if ! command -v docker >/dev/null 2>&1; then
    return 0
  fi
  if ! docker ps -a --format '{{.Names}}' | grep -qx "$MT5_CONTAINER"; then
    return 0
  fi
  echo "    Installing xdotool in container '$MT5_CONTAINER' (popup dismissal)..."
  docker exec -u 0 "$MT5_CONTAINER" sh -c \
    'DEBIAN_FRONTEND=noninteractive apt-get update -qq' >/dev/null 2>&1 || true
  docker exec -u 0 "$MT5_CONTAINER" sh -c \
    'DEBIAN_FRONTEND=noninteractive apt-get install -y -qq xdotool' >/dev/null 2>&1 || true
  if docker exec -u 0 "$MT5_CONTAINER" sh -c 'command -v xdotool >/dev/null 2>&1'; then
    echo "    xdotool installed in container."
  else
    echo "    WARNING: xdotool install failed in container (bridge will retry later)."
  fi
  return 0
}

# ---------- 1. system packages + Python environment ----------
say "[1/6] Installing system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y python3 python3-venv python3-pip curl ca-certificates

# ---------- 2. bridge files ----------
say "[2/6] Downloading bridge.py and scalper_daemon.py to $BRIDGE_DIR"
mkdir -p "$BRIDGE_DIR"
for file in bridge.py scalper_daemon.py; do
  url="${BRIDGE_SOURCE_URL}/${file}"
  echo "    $url"
  curl -fsSL --retry 3 --retry-delay 2 -A "EA-Migrate-Ubuntu-Installer/1.0" \
    "$url" -o "$BRIDGE_DIR/$file"
  python3 -m py_compile "$BRIDGE_DIR/$file"
done
chmod 644 "$BRIDGE_DIR/bridge.py" "$BRIDGE_DIR/scalper_daemon.py"
# Keep bridge logs/state private to root.
chmod 700 "$BRIDGE_DIR"

# ---------- 3. Python dependencies inside a venv ----------
say "[3/6] Installing Python packages (fastapi, uvicorn, mt5linux, rpyc)"
if [ ! -x "$BRIDGE_DIR/.venv/bin/python" ]; then
  python3 -m venv "$BRIDGE_DIR/.venv"
fi
"$BRIDGE_DIR/.venv/bin/python" -m pip install --quiet --upgrade pip
# mt5linux 0.1.9 pins numpy==1.21.4 in its metadata, which has no build for
# current Python (3.13/3.14). It only needs numpy + rpyc to import, so install
# the real dependencies separately and install mt5linux itself with --no-deps.
"$BRIDGE_DIR/.venv/bin/python" -m pip install --quiet fastapi uvicorn \
  "rpyc==5.0.1" numpy
"$BRIDGE_DIR/.venv/bin/python" -m pip install --quiet --no-deps "mt5linux==0.1.9"
"$BRIDGE_DIR/.venv/bin/python" -c "import rpyc, numpy, mt5linux; print('    packages ok: rpyc', rpyc.__version__, '/ numpy', numpy.__version__)"

# ---------- 4. optional: Docker + MetaTrader 5 container ----------
if [ "$WITH_MT5_DOCKER" = "1" ]; then
  say "[4/6] Installing Docker and the MT5 container (name: $MT5_CONTAINER)"
  if ! command -v docker >/dev/null 2>&1; then
    curl -fsSL https://get.docker.com | sh
  fi
  systemctl enable --now docker
  if ! docker ps -a --format '{{.Names}}' | grep -qx "$MT5_CONTAINER"; then
    MT5_VNC_PASSWORD="${MT5_VNC_PASSWORD:-$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 14)}"
    printf 'MT5 VNC login\n  user: %s\n  password: %s\n' \
      "$MT5_VNC_USER" "$MT5_VNC_PASSWORD" > "$BRIDGE_DIR/mt5-vnc-login.txt"
    chmod 600 "$BRIDGE_DIR/mt5-vnc-login.txt"
    docker volume create "${MT5_CONTAINER}-config" >/dev/null
    docker rm -f "$MT5_CONTAINER" >/dev/null 2>&1 || true
    docker run -d --name "$MT5_CONTAINER" --restart unless-stopped \
      -p 127.0.0.1:3000:3000 -p 127.0.0.1:8001:8001 \
      -e "CUSTOM_USER=${MT5_VNC_USER}" \
      -e "PASSWORD=${MT5_VNC_PASSWORD}" \
      -v "${MT5_CONTAINER}-config:/config" \
      "$MT5_IMAGE"
    echo "    MT5 container started (first start installs MT5, 5-10 minutes)."
    echo "    VNC login saved in: $BRIDGE_DIR/mt5-vnc-login.txt"
  else
    docker start "$MT5_CONTAINER" >/dev/null 2>&1 || true
    echo "    Existing MT5 container '$MT5_CONTAINER' found."
  fi
else
  say "[4/6] Skipping MT5 Docker install (use --with-mt5-docker to add it)"
  if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' | grep -qx "$MT5_CONTAINER"; then
    echo "    MT5 container '$MT5_CONTAINER' is running."
  else
    echo "    WARNING: no running container named '$MT5_CONTAINER' yet."
    echo "    The bridge needs it: MT5 under Wine + mt5linux on port 8001."
    echo "    Run again with --with-mt5-docker to create it."
  fi
fi

# After the MT5 container is created or started, install xdotool in it.
install_xdotool_in_container || true

# ---------- 5. systemd service for the bridge ----------
say "[5/6] Creating systemd service ea-migrate-bridge"
cat > /etc/systemd/system/ea-migrate-bridge.service <<UNIT
[Unit]
Description=EA Migrate MT5 Bridge (FastAPI + scalper daemon)
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${BRIDGE_DIR}
Environment=MT5_BRIDGE_KEY=${BRIDGE_KEY}
Environment=MT5_CONTAINER=${MT5_CONTAINER}
ExecStart=${BRIDGE_DIR}/.venv/bin/uvicorn bridge:app --host 0.0.0.0 --port ${BRIDGE_PORT}
Restart=always
RestartSec=5
StandardOutput=append:${BRIDGE_DIR}/bridge.log
StandardError=append:${BRIDGE_DIR}/bridge.log

[Install]
WantedBy=multi-user.target
UNIT
chmod 600 /etc/systemd/system/ea-migrate-bridge.service
systemctl daemon-reload
systemctl enable ea-migrate-bridge >/dev/null
systemctl restart ea-migrate-bridge

# ---------- optional: Caddy HTTPS reverse proxy ----------
PUBLIC_URL="http://${BRIDGE_PORT}"
MT5_VNC_URL=""
if [ "$WITH_CADDY" = "1" ]; then
  say "[5b/6] Installing Caddy reverse proxy (HTTPS)"
  if ! command -v caddy >/dev/null 2>&1; then
    apt-get install -y debian-keyring debian-archive-keyring apt-transport-https gnupg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
      | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
      > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -y
    apt-get install -y caddy
  fi
  PUBLIC_IP="$(curl -4 -fsS --max-time 10 https://api.ipify.org || true)"
  if [ -n "$PUBLIC_IP" ]; then
    BRIDGE_HOST="bridge.${PUBLIC_IP//./-}.sslip.io"
    MT5_HOST="mt5.${PUBLIC_IP//./-}.sslip.io"
    cat > /etc/caddy/Caddyfile <<CADDY
${BRIDGE_HOST} {
    reverse_proxy 127.0.0.1:${BRIDGE_PORT}
}

${MT5_HOST} {
    reverse_proxy 127.0.0.1:3000
}
CADDY
    systemctl enable caddy >/dev/null
    systemctl restart caddy
    PUBLIC_URL="https://${BRIDGE_HOST}"
    MT5_VNC_URL="https://${MT5_HOST}"
    echo "    Caddy serves: $PUBLIC_URL"
    echo "    MT5 browser desktop: $MT5_VNC_URL"
  else
    echo "    WARNING: could not read the public IP; Caddy not configured."
  fi
  if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
    ufw allow 80/tcp >/dev/null || true
    ufw allow 443/tcp >/dev/null || true
  fi
fi

# Open the bridge port if a firewall is active.
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow "${BRIDGE_PORT}/tcp" >/dev/null || true
fi

# ---------- 6. self-check ----------
say "[6/6] Self-check"
sleep 3
HEALTH=""
for _ in $(seq 1 15); do
  HEALTH="$(curl -fsS -m 10 -H "x-bridge-key: ${BRIDGE_KEY}" \
    "http://127.0.0.1:${BRIDGE_PORT}/health" 2>/dev/null || true)"
  [ -n "$HEALTH" ] && break
  sleep 2
done
if [ -n "$HEALTH" ]; then
  echo "    bridge /health : $HEALTH"
else
  echo "    bridge did not answer yet — check: journalctl -u ea-migrate-bridge -n 50"
fi

echo
echo "============================================================"
echo " Install finished"
echo "============================================================"
echo " Files      : $BRIDGE_DIR"
echo " Local URL  : http://127.0.0.1:${BRIDGE_PORT}"
echo " Public URL : ${PUBLIC_URL}"
echo " Bridge key : ${BRIDGE_KEY}  (must match MT5_BRIDGE_KEY in the app)"
echo
echo " Next steps:"
echo "  1. Log in to MetaTrader 5 in the MT5 browser desktop (works on a phone)."
if [ -n "$MT5_VNC_URL" ]; then
  echo "     Open in any browser: $MT5_VNC_URL"
else
  echo "     On a PC, make an SSH tunnel: ssh -L 3000:127.0.0.1:3000 root@<server-ip>"
  echo "     then open http://localhost:3000"
fi
echo "     Log in with:"
echo "         see $BRIDGE_DIR/mt5-vnc-login.txt"
echo "     In MT5: finish/close the first-run account wizard, log in to the broker,"
echo "     and add XAUUSD/BTCUSD etc. to Market Watch so history downloads."
echo "  2. Health check (after the MT5 wizard is closed and a broker is logged in):"
echo "         curl -H 'x-bridge-key: ${BRIDGE_KEY}' http://127.0.0.1:${BRIDGE_PORT}/health"
echo "  3. In the EA Migrate app (Vercel env), set the bridge address:"
echo "         VITE_MT5_BRIDGE_URL=${PUBLIC_URL}"
echo "     (and MT5_BRIDGE_URL=${PUBLIC_URL} for server functions), then redeploy."
echo "  4. Open the server firewall / cloud security group for port 80+443"
echo "     (or ${BRIDGE_PORT} when running without Caddy)."
echo
echo " Logs:"
echo "   journalctl -u ea-migrate-bridge -f"
echo "   $BRIDGE_DIR/bridge.log"
echo "   $BRIDGE_DIR/scalper-events.log"
echo "   $BRIDGE_DIR/scalper.state.json"
echo
