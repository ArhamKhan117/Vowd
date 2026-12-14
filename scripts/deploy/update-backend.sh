#!/usr/bin/env bash
# Updates the backend VM in place with this checkout's publishable files (never .env, keys/, data/
# or .fiber/), then rebuilds and restarts only the web app and the worker. Fiber nodes are never
# restarted here (holds may be live). The database is backed up first; migrations run when the
# worker starts, before the web app comes back.
#   bash scripts/deploy/update-backend.sh <vm name> <zone> <project> [testnet|mainnet]
# The mainnet deployment lives in /opt/vowd-mainnet with its own units and ports.
set -euo pipefail
VM=${1:?vm name}; ZONE=${2:?zone}; PROJECT=${3:?project}; TARGET=${4:-testnet}
case "$TARGET" in
  testnet) APP=/opt/vowd; UNIT=vowd; WEB=41000; HEALTH=41001; NODES="vowd-node@hub vowd-node@host" ;;
  mainnet) APP=/opt/vowd-mainnet; UNIT=vowd-mainnet; WEB=41032; HEALTH=41033; NODES="vowd-mainnet-hub" ;;
  *) echo "target must be testnet or mainnet"; exit 1 ;;
esac
GCLOUD=${GCLOUD:-gcloud}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

cd "$ROOT"
git ls-files -co --exclude-standard > "$WORK/vowd-files.txt"
COPYFILE_DISABLE=1 tar czf "$WORK/vowd-update.tgz" $( [ "$(uname)" = Darwin ] && echo --no-mac-metadata --no-xattrs ) -T "$WORK/vowd-files.txt"
"$GCLOUD" compute scp "$WORK/vowd-update.tgz" "$WORK/vowd-files.txt" "$VM:~/" --zone "$ZONE" --project "$PROJECT" --quiet

"$GCLOUD" compute ssh "$VM" --zone "$ZONE" --project "$PROJECT" --quiet --command "APP=$APP UNIT=$UNIT WEB=$WEB HEALTH=$HEALTH NODES=\"$NODES\"; "'set -euo pipefail
stamp=$(date -u +%Y%m%dT%H%M%S)
sudo -u vowd bash -lc "cd $APP && mkdir -p data/backups && node -e \"const D=require(\\\"better-sqlite3\\\"); new D(\\\"data/vowd.db\\\").backup(\\\"data/backups/vowd-$stamp.db\\\").then(()=>console.log(\\\"backup data/backups/vowd-$stamp.db\\\"))\""
gw_sum() { sudo bash -c "cat $APP/src/watchtower/*.ts $APP/src/lib/server/watchtower/*.ts 2>/dev/null | sha256sum"; }
GW_BEFORE=$(gw_sum)
sudo tar xzf ~/vowd-update.tgz -C $APP && rm ~/vowd-update.tgz
# Files removed or moved in the repository must go from the server too, or a stale page can break
# the build (two pages for one path). Only the source folders are pruned; data/, keys/, .env,
# .fiber/ and node_modules/ are never touched.
sudo bash -c "cd $APP && find src scripts tests public tools -type f 2>/dev/null | sort" > /tmp/vowd-have.txt
sort ~/vowd-files.txt > /tmp/vowd-keep.txt; rm ~/vowd-files.txt
comm -23 /tmp/vowd-have.txt /tmp/vowd-keep.txt > /tmp/vowd-stale.txt
echo "removed stale files: $(wc -l < /tmp/vowd-stale.txt)"
sudo bash -c "cd $APP && xargs -r -d \"\n\" rm -f < /tmp/vowd-stale.txt && find src scripts tests public tools -type d -empty -delete 2>/dev/null || true"
rm -f /tmp/vowd-have.txt /tmp/vowd-keep.txt /tmp/vowd-stale.txt
# Leftover macOS metadata files from earlier bundles.
sudo find $APP -path $APP/node_modules -prune -o -name "._*" -type f -print > /tmp/vowd-meta.txt
sudo xargs -r -d "\n" rm -f < /tmp/vowd-meta.txt; echo "removed metadata files: $(wc -l < /tmp/vowd-meta.txt)"; rm -f /tmp/vowd-meta.txt
sudo chown -R vowd:vowd $APP
# A failed build stops here, before the running web app and worker are touched.
sudo -u vowd bash -lc "set -o pipefail; cd $APP && npm ci --no-audit --no-fund 2>&1 | tail -1 && npx next build > /tmp/vowd-build.log 2>&1 || { tail -40 /tmp/vowd-build.log; exit 1; }; grep -E \"Compiled|rror\" /tmp/vowd-build.log"
sudo systemctl stop $UNIT-web $UNIT-worker
sudo systemctl start $UNIT-worker
for i in $(seq 1 30); do curl -sf localhost:$HEALTH/health >/dev/null 2>&1 && break; sleep 2; done
sudo systemctl start $UNIT-web
for i in $(seq 1 30); do curl -sf localhost:$WEB/api/health >/dev/null 2>&1 && break; sleep 2; done
# The watchtower gateway, once installed, restarts only when its own code changed: fiber-js never
# reconnects its watchtower socket, so a restart leaves every open page unreported until reopened.
GW=""
if systemctl is-enabled $UNIT-watchtower-gateway >/dev/null 2>&1; then
  GW=$UNIT-watchtower-gateway
  if [ "$(gw_sum)" != "$GW_BEFORE" ]; then sudo systemctl restart $GW; echo "watchtower gateway restarted (its code changed)"; fi
fi
systemctl is-active $UNIT-worker $UNIT-web $GW $NODES | tr "\n" " "; echo
sudo journalctl -u $UNIT-worker --no-pager -n 30 | grep -E "Rebuilt|migrat|rror" | tail -5 | cut -c 60-240'
