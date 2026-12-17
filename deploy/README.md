# Deploying Vowd (no Docker)

## Local testnet

Runs Vowd's own hub and receiving node on this machine against Fiber testnet (ports 41010-41021).

```bash
npm install
npm run nodes:setup         # installs fnn v0.10.1, creates keys (git-ignored), writes configs
npm run nodes:biscuit       # receiving node Biscuit key and the invoice-only token
npm run faucet -- --claim 100000   # testnet CKB to the treasury (one claim per IP per 24 h)
npm run faucet -- --fund-nodes
npm run nodes:start
npx tsx scripts/nodes/open-host-channel.ts <receiving node address> 12000   # private channel, fee 0, hop delta 4 h
npm run local -- --testnet
```

## One server

Target: one small Linux VPS (Ubuntu 24.04, 2 vCPU, 4 GB RAM is plenty), two DNS names, Node.js 22, Caddy.

1. DNS: point `vowd.example.org` and `hub.vowd.example.org` at the server.
2. As root: create a `vowd` user, install Node.js 22, Caddy and the GitHub CLI, and clone the repo to `/opt/vowd`.
3. As `vowd` in `/opt/vowd`:

```bash
npm ci
npm run nodes:setup
npm run nodes:biscuit
```

4. Edit `/opt/vowd/.env`:

```bash
VOWD_PUBLIC_URL=https://vowd.example.org
HUB_PUBLIC_MULTIADDR=/dns4/hub.vowd.example.org/tcp/443/wss
FIBER_MODE=testnet
VOWD_DEMO_HOSTS=1
VOWD_TRUSTED_PROXY_HEADER=x-forwarded-for
MAIL_PROVIDER=dev
```

- `VOWD_TRUSTED_PROXY_HEADER=x-forwarded-for`: Caddy sets this header to the visitor's address, and Vowd reads its last entry for per-address rate limits.
  Without it every visitor shares one limit (sign-in and demo accounts would run out for everyone at once).
  Only set it while the app listens on 127.0.0.1 behind Caddy, or anyone could choose their own address.
- Email: the hosted demo runs without email on purpose (`MAIL_PROVIDER=dev`); judges sign in as demo hosts (`VOWD_DEMO_HOSTS=1`).
  For real email set `MAIL_PROVIDER=resend`, `RESEND_API_KEY` and `MAIL_FROM`.
  If `MAIL_PROVIDER` is left unset on a public URL, the web app and worker log a loud warning and every email stays unsent in the outbox (`provider_id = 'dev-not-sent'`).
- Do not set `VOWD_DEV_MAILBOX` on the hosted demo.
  If it is set, `/dev/mailbox` is public and display-only: sign-in emails are left out, ticket links have their secret removed and addresses are masked.

5. Fund and start the nodes, open the hub-to-host channel, seed and build:

```bash
npm run faucet -- --claim 100000
npm run faucet -- --fund-nodes
sudo systemctl enable --now vowd-node@hub vowd-node@host
npx tsx scripts/spikes/run.ts host-channel
npm run seed
npm run build
```

6. Install the units and the Caddyfile (edit the domains first):

```bash
sudo cp deploy/systemd/*.service /etc/systemd/system/
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl daemon-reload
sudo systemctl enable --now vowd-web vowd-worker
sudo systemctl reload caddy
```

7. Check: `npm run verify -- --base https://vowd.example.org --skip-tests`.

Rules:
- Fix the domain before the first guest: passkeys and the browser wallet's IndexedDB are bound to the origin.
- Never restart `vowd-node@*` while a hold is live; `npm run nodes:status` shows pending TLCs.
- Back up `.fiber/*/fiber/store` daily, but never restore over a running node.
- Node RPC listens on 127.0.0.1 only; only Caddy's ports 80 and 443 are public.

## Split deployment: pages on Vercel, backend on a GCP VM

The browser only ever talks to the Vercel origin: `next.config.ts` rewrites `/api/*` and `/auth/*` to the backend when `VOWD_BACKEND_ORIGIN` is set, so passkeys, cookies and the browser wallet stay bound to one origin even if the backend moves.
Browser Fiber nodes dial the hub directly over WebSocket on the VM.

1. GCP: a project with billing enabled, one Ubuntu 24.04 VM (e2-medium, 20 GB disk), a static external IP, and a firewall rule allowing TCP 80 and 443.
   For example: `gcloud compute addresses create vowd-ip --region europe-west1`, then `gcloud compute instances create vowd --zone europe-west1-b --machine-type e2-medium --image-family ubuntu-2404-lts-amd64 --image-project ubuntu-os-cloud --boot-disk-size 20GB --address <IP> --tags http-server,https-server` (the tags match a rule allowing 80 and 443).
   A billing account pays for a limited number of projects; when it is full, put the VM in an existing billed project.
2. Locally: `npx tsx scripts/deploy/make-bundle.ts --ip <static IP> --public-url https://<vercel domain> --out <dir outside the repo>`.
   It writes fresh secrets and a new invoice-only token into the bundle (never into the repository) and prints the backend origin (`https://api-<ip>.sslip.io`).
3. Copy `vowd-bundle.tgz` and `deploy/gcp-bootstrap.sh` to the VM (`gcloud compute scp`) and run `bash gcp-bootstrap.sh`.
   It installs Node 22 and Caddy, starts both Fiber nodes, claims testnet CKB from the faucet (the VM's own IP), funds the nodes, opens the hub-to-host channel, seeds the judge event, builds and starts the API and the worker, and turns on TLS.
4. Vercel: `vercel project add <name>`, `vercel link --yes --project <name>`, `vercel env add VOWD_BACKEND_ORIGIN production` (value `https://api-<ip>.sslip.io`) and `vercel env add FIBER_MODE production` (value `testnet`), then `vercel deploy --prod`.
   Vercel holds no secrets; `.vercelignore` keeps `.env`, `keys/`, node state and private notes out of the upload, and `vercel.json` names the Next.js framework.
5. Check: `npm run verify -- --base https://<vercel domain> --skip-tests --ui`, then `npx tsx scripts/e2e/live-check.ts https://<vercel domain> 8` (demo host, event, a first-time guest who waits 8 minutes on the ticket, door scan).
6. Ops scripts that read the database (`npm run sessions`, `npm run host-link`, `npm run metrics`) run on the VM in `/opt/vowd` as the `vowd` user.
7. Custom domain (Vowd uses `vowd.online` for testnet and `mainnet.vowd.online` for mainnet, on Cloudflare): add each domain to its Vercel project (`vercel domains add <domain> <project>`), then create the DNS records Vercel asks for with the proxy off (DNS only): `A @ 76.76.21.21` for the apex and `CNAME <sub> cname.vercel-dns.com` for subdomains.
   Set `VOWD_PUBLIC_URL` in the backend's `.env` to the site's address (email links use it), set `VOWD_NETWORK_LINKS` on both Vercel projects and both backends to `testnet=<testnet address>,mainnet=<mainnet address>`, then redeploy.
   The watchtower gateways read their allowed sites when they start: add any older addresses to `WATCHTOWER_ALLOWED_ORIGINS` in the same `.env` (wallets made there keep reporting), then `sudo systemctl restart vowd-watchtower-gateway vowd-mainnet-watchtower-gateway`.
   A guest's wallet and passkey belong to the site's address, so wallets made on an older address stay there.

The proxy header is `x-vercel-forwarded-for`, set by the bundle.
Nodes run under systemd here, so `npm run nodes:status` reports them as running because their RPC answers (there is no `fnn.pid`).
Never restart `vowd-node@hub` or `vowd-node@host` while a hold is live.

## Updating and operating the hosted backend

- `bash scripts/deploy/update-backend.sh <vm> <zone> <project>` backs up the database, syncs this checkout's publishable files, rebuilds, and restarts the worker (which runs migrations) and then the web app.
  It never restarts a Fiber node.
- Vowd's receiving node for demo accounts runs on its own small server: `scripts/deploy/make-receiver.ts` and `deploy/receiver-bootstrap.sh` set it up, and its P2P and RPC ports accept only the app server's private address.
  When the app moves to a new receiving node, list the previous one in `VOWD_TRUSTED_NODE_RPC_URLS` so holds still on it keep resolving.
- `npx tsx scripts/nodes/split-hub-funds.ts 30 250` gives the hub many spendable cells, so it can fund several new guest channels at the same moment.

## Mainnet: a capped demo beside testnet

Mainnet runs as its own deployment on the same two servers, with its own database, treasury, hub, receiving node and Vercel project.
Nothing is shared with testnet, so a mainnet change can never touch a testnet hold.

| Part | Testnet | Mainnet |
| --- | --- | --- |
| App directory on the app server | `/opt/vowd` | `/opt/vowd-mainnet` |
| Hub (P2P/WS, RPC) | 41010, 41011 | 41030, 41031 |
| Web app, worker health | 41000, 41001 | 41032, 41033 |
| Receiving node on the receiving server | `fnn-receiver`, 41020/41021 | `fnn-receiver-mainnet`, 41030/41031 |
| Units | `vowd-node@hub`, `vowd-web`, `vowd-worker` | `vowd-mainnet-hub`, `vowd-mainnet-web`, `vowd-mainnet-worker` |
| Public names | `api-<ip>.sslip.io`, `hub-<ip>.sslip.io`, `tower-<ip>.sslip.io` | `api-mainnet-<ip>.sslip.io`, `hub-mainnet-<ip>.sslip.io`, `tower-mainnet-<ip>.sslip.io` |
| Watchtower node on the receiving server | `fnn-watchtower`, 41024/41025 | `fnn-watchtower-mainnet`, 41034/41035 |
| Watchtower gateway on the app server | `vowd-watchtower-gateway`, 41005 | `vowd-mainnet-watchtower-gateway`, 41036 |

Mainnet runs with caps while it grows: hosts are named in `VOWD_HOST_ALLOWLIST`, every event needs its invite link, bonds are at most 20 CKB, events at most 10 seats, at most 10 holds are live at once, and the treasury has a total gift budget (1,720 CKB: eight guests at 215 CKB, a 150 CKB channel plus a change cell).
`VOWD_PAUSED=1` stops new reservations, holds and gifts at once; holds already taken resolve as normal.
The app refuses to start on mainnet with demo host accounts, a public dev mailbox or no host allowlist.

Set it up:

1. `npx tsx scripts/deploy/make-mainnet.ts --ip <app public IP> --app-ip <app private IP> --receiver-ip <receiver private IP> --public-url https://<mainnet site> --testnet-url https://<testnet site> --hosts <host emails> --out <dir outside the repo>`.
2. Copy `<out>/receiver` to the receiving server and run `sudo bash receiver-bootstrap.sh` in it.
3. Copy `<out>/app` to the app server and run `sudo bash mainnet-bootstrap.sh` in it.
   It prints the treasury and hub addresses; the keys behind them are generated on the server.
4. Send the treasury its funds (the live demo started with about 6,450 CKB).
   From `/opt/vowd-mainnet` as user `vowd`, `npx tsx scripts/deploy/mainnet-ops.ts` funds the rest:
   - `send <receiving node address> 210` gives the receiving node its 100 CKB channel share plus room for a change cell (110 CKB is not enough: fnn needs at least 61 CKB of change);
   - `split-hub 8 110` gives the hub one cell per guest channel it will co-fund;
   - `send <hub address> 520` and then `open-channel <receiver multiaddr> 500` opens the private hub-to-receiver channel (about 400 CKB for bonds);
   - `balances` shows where everything stands; the treasury keeps the eight guest gifts (1,720 CKB), the badge budget (`VOWD_BADGE_BUDGET_CKB`, 1,800 CKB for about five badges and one collection) and fees.
5. `bash scripts/deploy/update-backend.sh <vm> <zone> <project> mainnet` installs, builds and starts the mainnet web app and worker.
6. Create the Vercel project for mainnet from the same code with `FIBER_MODE=mainnet`, `VOWD_BACKEND_ORIGIN=https://api-mainnet-<ip>.sslip.io` and `VOWD_NETWORK_LINKS=testnet=https://<testnet site>,mainnet=https://<mainnet site>`, and add the same `VOWD_NETWORK_LINKS` to the testnet project so both headers show the switch.
7. Sign in with `npm run host-link <email>` on the server, then `npx tsx scripts/deploy/connect-host-node.ts <email>` there connects the host to the receiving node (the node's token never leaves the server); create invite-only events.
8. `npx tsx scripts/e2e/mainnet-journey.ts signin '<link>'` and `... run` run two real guests through the mainnet site (gift, channel, bond, door release, badge, a no-show kept).

## Automatic updates

Ubuntu installs security updates every day, and its needrestart step restarts every service using an updated library, Fiber nodes included.
A node restarted while a hold is live loses it (fnn v0.10.1), so the bootstrap scripts write `/etc/needrestart/conf.d/50-vowd.conf` with `$nrconf{restart} = 'l';`: updates still install, and services are only listed.
Restart the nodes by hand when no hold is live, after checking with `npm run nodes:status` or the hub's `pending_tlcs`.

## Watchtower

A guest's wallet runs in a browser tab, so nobody watches its channel once the tab closes.
Vowd runs a watchtower for each network: fnn's own watchtower, in an fnn node with only its watchtower and info RPC switched on and no channels, on the receiving server.
Guest nodes reach it through the watchtower gateway on the app server (`src/watchtower/main.ts`), because fnn tells watchtower callers apart only by a token a browser node cannot send.
The gateway takes a per-wallet token in the URL, accepts only channels Vowd's hub really has, lets only the wallet that registered a channel change it, and forwards only watchtower calls.

1. `npx tsx scripts/deploy/make-receiver.ts --watchtower --bind <receiver private IP> --app-ip <app private IP> --p2p 41024 --rpc 41025 --out <dir>` (mainnet: `--network mainnet --p2p 41034 --rpc 41035`), then `sudo bash receiver-bootstrap.sh` from `<dir>/receiver` on the receiving server.
2. Send the watchtower node's address (from its `node_info`) about 200 CKB: it pays the fee of any claim it makes.
3. In the app's `.env` add `WATCHTOWER_UPSTREAM_URL` (from `<dir>/app.env`), `WATCHTOWER_GATEWAY_PORT` (41005 or 41036) and `WATCHTOWER_GATEWAY_DB=./data/watchtower-gateway.db`; install `deploy/systemd/vowd-watchtower-gateway.service` (or the mainnet one) and add a Caddy site `tower-<ip>.sslip.io` proxying to that port.
4. Set `VOWD_WATCHTOWER_URL=wss://tower-<ip>.sslip.io` and restart the web app.
   Guest wallets check `/health` before they start and run without the watchtower when it is down.
5. Payouts: fnn's watchtower pays what it settles from a closed guest channel to its own key, so give the worker that key and it forwards each share to the guest.
   From your machine, stream the node's encrypted key and password file into the app server and decrypt there (nothing touches your disk):
   `gcloud compute ssh <receiver> --command "sudo tar cf - -C / var/lib/fnn/watchtower/ckb/key etc/fnn-watchtower.env" | gcloud compute ssh <app server> --command "..."` running `scripts/deploy/export-watchtower-key.ts - keys/watchtower.key` with that password, then set `WATCHTOWER_KEY_FILE=./keys/watchtower.key` and restart the worker.
6. `update-backend.sh` restarts the gateway only when its own code changed: browser nodes never reconnect a dropped watchtower link, so every restart leaves open pages unreported until they are reopened.

`npm run verify:fiber:mainnet` checks the mainnet Fiber scripts and the fnn binary against their official sources.

## Email with Resend

Vowd sends sign-in links, tickets, waitlist offers and reminders through Resend.
Resend's free plan covers 3,000 emails a month and 100 a day, which is plenty for Vowd's sessions.

1. Create a Resend account, add a domain you own, and add the DNS records Resend shows (SPF and DKIM) at your DNS provider.
   Wait until Resend shows the domain as verified.
2. Create an API key with sending access.
3. In the backend's `.env`, set `MAIL_PROVIDER=resend`, `RESEND_API_KEY=<key>`, `MAIL_FROM=Vowd <tickets@your-domain>` and, if you like, `MAIL_REPLY_TO=<your inbox>`.
4. `npm run mail:check -- --send <your address>` from the app directory checks the key, the domain and delivery.
5. Restart the web app and the worker (`update-backend.sh` does it).
   Pages stop mentioning the dev mailbox on their own.

Every email carries an idempotency key, so a retry after a crash never sends a second copy, and sends are spaced to stay under Resend's rate limit.
The app refuses to start with `MAIL_PROVIDER=resend` and no key or a placeholder sender.
