#!/usr/bin/env bash
# Sets up Vowd's mainnet deployment beside testnet on the app server: /opt/vowd-mainnet with its own
# database, treasury, Fiber hub (ports 41030/41031) and app (41032, worker health 41033). Run as root
# from the folder made by scripts/deploy/make-mainnet.ts. The treasury and hub keys are generated
# here and never leave the server. Starts only the hub; the web app and worker start with
# `scripts/deploy/update-backend.sh <vm> <zone> <project> mainnet` once the treasury is funded.
set -euo pipefail
cd "$(dirname "$0")"
APP=/opt/vowd-mainnet
id vowd >/dev/null
[ -x /opt/vowd/.fiber/bin/fnn ] || { echo "the testnet deployment's verified fnn binary is missing"; exit 1; }

install -d -m 700 -o vowd -g vowd "$APP"
tar xzf code.tgz -C "$APP"
if [ ! -f "$APP/.env" ]; then
  install -m 600 -o vowd -g vowd mainnet.env "$APP/.env"
  echo "FIBER_SECRET_KEY_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=')" >> "$APP/.env"
fi
install -d -m 700 -o vowd -g vowd "$APP/keys" "$APP/data" "$APP/.fiber" "$APP/.fiber/bin" "$APP/.fiber/hub" "$APP/.fiber/hub/ckb"
umask 077
[ -f "$APP/keys/treasury.key" ] || openssl rand -hex 32 > "$APP/keys/treasury.key"
[ -f "$APP/.fiber/hub/ckb/key" ] || openssl rand -hex 32 > "$APP/.fiber/hub/ckb/key"
umask 022
install -m 600 hub-config.yml "$APP/.fiber/hub/config.yml"
install -m 755 /opt/vowd/.fiber/bin/fnn "$APP/.fiber/bin/fnn"
chown -R vowd:vowd "$APP"

# Records the hub's address before fnn encrypts its key file on first start.
sudo -u vowd bash -lc "cd $APP && npm ci --no-audit --no-fund 2>&1 | tail -1 && npx tsx scripts/deploy/mainnet-ops.ts addresses"

install -m 644 vowd-mainnet-hub.service vowd-mainnet-web.service vowd-mainnet-worker.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now vowd-mainnet-hub
for i in $(seq 1 30); do
  curl -sf -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"node_info","params":[]}' http://127.0.0.1:41031 >/dev/null && break
  sleep 2
done
systemctl is-active vowd-mainnet-hub

if ! grep -q "api-mainnet-" /etc/caddy/Caddyfile; then
  cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.before-mainnet"
  cat caddy-mainnet.snippet >> /etc/caddy/Caddyfile
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
  systemctl reload caddy
fi
echo "Mainnet hub running. Fund the treasury address above, then see deploy/README.md (Mainnet)."
