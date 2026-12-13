#!/usr/bin/env bash
# Sets up a receiving Fiber node (fnn v0.10.1) on a fresh Ubuntu 24.04 server, run as root from the
# folder made by scripts/deploy/make-receiver.ts (config.yml, receiver.conf, this script).
# The node key is generated here and never leaves the server; the RPC needs a Biscuit token and the
# firewall only lets the app server reach the P2P and RPC ports. Several nodes can share a server
# (testnet and mainnet): receiver.conf names each one (NAME, its ports), and each gets its own
# directory, key, password file and systemd unit. Firewall rules are added, never reset.
set -euo pipefail
cd "$(dirname "$0")"
source ./receiver.conf
NAME=${NAME:-fnn-receiver}
# The first receiver predates NAME and lives in /var/lib/fnn/node.
if [ "$NAME" = fnn-receiver ]; then NODE_DIR=/var/lib/fnn/node; else NODE_DIR=/var/lib/fnn/${NAME#fnn-}; fi

FNN_VERSION=v0.10.1
ASSET="fnn_${FNN_VERSION}-x86_64-linux-portable.tar.gz"
# GitHub's published digest for the official release asset.
ASSET_SHA256=a60206ba5f7056ba939cb889c9468f9892f9279c4e735ff3cdd555a692586bd7

apt-get update -y >/dev/null
DEBIAN_FRONTEND=noninteractive apt-get install -y curl ca-certificates ufw openssl >/dev/null
# Security updates still install, but never restart services: a Fiber node restarted while a hold
# is live loses it (fnn v0.10.1). Restart nodes by hand when no hold is live.
mkdir -p /etc/needrestart/conf.d
printf '%s\n' "\$nrconf{restart} = 'l';" > /etc/needrestart/conf.d/50-vowd.conf
id fnn >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/fnn --shell /usr/sbin/nologin fnn

if [ ! -x /usr/local/bin/fnn ]; then
  work=$(mktemp -d)
  curl -fsSL -o "$work/$ASSET" "https://github.com/nervosnetwork/fiber/releases/download/${FNN_VERSION}/${ASSET}"
  echo "${ASSET_SHA256}  $work/$ASSET" | sha256sum -c -
  tar xzf "$work/$ASSET" -C "$work"
  install -m 755 "$(find "$work" -type f -name fnn | head -1)" /usr/local/bin/fnn
  rm -rf "$work"
fi
/usr/local/bin/fnn --version

install -d -m 700 -o fnn -g fnn "$NODE_DIR" "$NODE_DIR/ckb"
install -m 600 -o fnn -g fnn config.yml "$NODE_DIR/config.yml"
if [ ! -f "$NODE_DIR/ckb/key" ]; then
  # fnn encrypts this key with FIBER_SECRET_KEY_PASSWORD on first start.
  umask 077; openssl rand -hex 32 > "$NODE_DIR/ckb/key"; chown fnn:fnn "$NODE_DIR/ckb/key"
fi
if [ ! -f "/etc/${NAME}.env" ]; then
  umask 077; echo "FIBER_SECRET_KEY_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=')" > "/etc/${NAME}.env"
fi

# A small swap file keeps an e2-micro class machine stable.
if ! swapon --show | grep -q swapfile; then
  fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  echo "/swapfile none swap sw 0 0" >> /etc/fstab
fi

cat > "/etc/systemd/system/${NAME}.service" <<UNIT
# Never restart while a hold is live (fnn v0.10.1 hold crash recovery is unmerged).
[Unit]
Description=Fiber ${ROLE:-receiving} node (fnn ${FNN_VERSION})
After=network-online.target
Wants=network-online.target

[Service]
User=fnn
WorkingDirectory=/var/lib/fnn
EnvironmentFile=/etc/${NAME}.env
Environment=RUST_LOG=info
ExecStart=/usr/local/bin/fnn -c ${NODE_DIR}/config.yml -d ${NODE_DIR}
Restart=on-failure
RestartSec=10
KillSignal=SIGTERM
TimeoutStopSec=60

[Install]
WantedBy=multi-user.target
UNIT

if ! ufw status | grep -q "Status: active"; then
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw allow 22/tcp >/dev/null
fi
ufw allow from "$APP_IP" to any port "$P2P_PORT" proto tcp >/dev/null
ufw allow from "$APP_IP" to any port "$RPC_PORT" proto tcp >/dev/null
ufw --force enable >/dev/null

systemctl daemon-reload
systemctl enable --now "$NAME"
sleep 5
systemctl is-active "$NAME"
echo "Fiber ${ROLE:-receiving} node running. P2P ${P2P_PORT} and RPC ${RPC_PORT} accept only ${APP_IP}."
