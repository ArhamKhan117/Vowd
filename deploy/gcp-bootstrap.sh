#!/usr/bin/env bash
# Runs once on a fresh Ubuntu 24.04 VM (as a sudo user) to bring up Vowd's backend:
# Fiber hub and host node, worker, API server and Caddy with automatic TLS on sslip.io names.
# Expects the bundle from scripts/deploy/make-bundle.ts at ~/vowd-bundle.tgz.
#   bash gcp-bootstrap.sh
set -euo pipefail

sudo apt-get update -y
sudo apt-get install -y curl ca-certificates gnupg build-essential python3 debian-keyring debian-archive-keyring apt-transport-https
# Security updates still install, but never restart services: a Fiber node restarted while a hold
# is live loses it (fnn v0.10.1). Restart nodes by hand when no hold is live.
sudo mkdir -p /etc/needrestart/conf.d
printf '%s\n' "\$nrconf{restart} = 'l';" | sudo tee /etc/needrestart/conf.d/50-vowd.conf >/dev/null
if ! command -v node >/dev/null || ! node -v | grep -q '^v22'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
  sudo apt-get update -y && sudo apt-get install -y caddy
fi
id vowd >/dev/null 2>&1 || sudo useradd --system --create-home --shell /bin/bash vowd
sudo mkdir -p /opt && sudo tar xzf ~/vowd-bundle.tgz -C /opt && sudo chown -R vowd:vowd /opt/vowd
# A 2 GB swap file keeps `next build` from running out of memory on small machines.
if ! swapon --show | grep -q swapfile; then
  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
  echo "/swapfile none swap sw 0 0" | sudo tee -a /etc/fstab >/dev/null
fi

sudo -u vowd bash -lc 'cd /opt/vowd && npm ci --no-audit --no-fund && npx tsx scripts/nodes/setup.ts'
sudo sh -c "cp /opt/vowd/deploy/systemd/*.service /etc/systemd/system/"
sudo systemctl daemon-reload
sudo systemctl enable --now vowd-node@hub vowd-node@host
# The faucet allows one claim per IP per day; await-funds keeps retrying until the treasury holds CKB.
sudo -u vowd bash -lc 'cd /opt/vowd && npx tsx scripts/nodes/faucet.ts --claim 100000' || true
echo "Waiting for the faucet to fund the treasury..."
sudo -u vowd bash -lc 'cd /opt/vowd && npx tsx scripts/nodes/await-funds.ts && npx tsx scripts/nodes/faucet.ts --fund-nodes'
# Many small hub cells, so the hub can fund several new guest channels at the same moment.
sudo -u vowd bash -lc 'cd /opt/vowd && sleep 30 && npx tsx scripts/nodes/split-hub-funds.ts 30 250'
PEER=$(sudo -u vowd bash -lc 'cd /opt/vowd && node --input-type=module -e "process.loadEnvFile(\".env\"); const r = await fetch(\"http://127.0.0.1:41021\", {method:\"POST\", headers:{\"content-type\":\"application/json\", authorization:\"Bearer \"+process.env.HOST_NODE_TOKEN}, body: JSON.stringify({jsonrpc:\"2.0\",id:1,method:\"node_info\",params:[]})}); const { nodeIdToPeerId } = await import(\"@fiber-pay/sdk\"); console.log(await nodeIdToPeerId((await r.json()).result.pubkey))"')
# Retries until the hub's funding transaction has confirmed.
for attempt in $(seq 1 20); do
  sudo -u vowd bash -lc "cd /opt/vowd && npx tsx scripts/nodes/open-host-channel.ts /ip4/127.0.0.1/tcp/41020/p2p/$PEER 12000" && break
  echo "Channel open failed (attempt $attempt); retrying in 30 s"; sleep 30
done
sudo -u vowd bash -lc 'cd /opt/vowd && npx tsx scripts/seed.ts && npx next build'
sudo systemctl enable --now vowd-web vowd-worker
sudo sh -c "cp /opt/vowd/deploy/Caddyfile.generated /etc/caddy/Caddyfile"
sudo systemctl reload caddy
echo "Backend up. Check: curl https://$(sudo grep -o 'api-[0-9-]*\.sslip\.io' /opt/vowd/deploy/Caddyfile.generated)/api/health"
