# Receiving holds on your own Fiber node

In the default mode the holds for your events are received by your own Fiber node, so Vowd never holds your guests' bonds or your no-show forfeits.
Vowd's hub only routes: guests pay through it to your node over a private channel that Vowd funds on its side.

## What you need

- An always-on fnn v0.10.1 node (a small server, or Fiber Studio on a desktop that stays online during your events).
- About 250 CKB on the node's on-chain address (your side of the channel adds about 100 CKB as reserve, fnn keeps at least 61 CKB as change, plus fees).
- Its JSON-RPC reachable by Vowd over HTTPS, with Biscuit auth turned on.

## Steps

1. Generate a Biscuit key pair and set the public key in your node's `config.yml` under `rpc.biscuit_public_key` (see fnn's `docs/biscuit-auth.md`).
   With auth on, every RPC call needs a token.
2. Mint a token with exactly these facts and nothing else:

```
read("invoices");
write("invoices");
read("node");
```

   With it Vowd can create, read, cancel and settle invoices and read node info.
   It cannot open channels, send payments or touch peers: fnn refuses those methods.
3. Put the RPC behind TLS (a reverse proxy such as Caddy) and, where you can, allow only Vowd's server address.
4. In Vowd, open **Settings**, under **Receiving node** choose **Connect your node**, paste the RPC URL and the token, and press **Test connection**.
   Vowd reads `node_info`, creates a 1 CKB probe hold invoice and cancels it at once.
5. Send Vowd your node's P2P address (`/dns4/<host>/tcp/<port>/p2p/<peer id>`).
   Vowd's operator runs `npx tsx scripts/nodes/open-host-channel.ts <address>`, which opens a private channel funded on Vowd's side with zero forwarding fee.
   Your console switches from "Hub channel opening" to "Hub channel ready" on your next visit.

## Quick start on a fresh Ubuntu server

Vowd ships the kit it uses for its own receiving node.
It installs fnn v0.10.1 only after checking the release's published SHA-256 digest, creates the node key on the server itself, runs the node under systemd, and opens the P2P and RPC ports to one address only.

1. On a machine with this repository: `npx tsx scripts/deploy/make-receiver.ts --bind <server's address> --app-ip <address allowed to reach it> --out <folder outside the repo>`.
   It writes the node's `config.yml` with Biscuit auth on, and an invoice-only token in `app.env`.
2. Copy `<out>/receiver` to the server and run `sudo bash receiver-bootstrap.sh` there.
3. Put the RPC behind TLS, or keep it on a private network shared with the caller, and continue with step 4 above using the token from `app.env`.

## What happens at your events

- When a guest locks, Vowd asks your node for a hold invoice on a hash it generated; the guest's browser pays it through the hub.
- At check-in Vowd calls `cancel_invoice` on your node: the hold fails back to the guest and nothing moves.
- After end plus grace, if anyone checked in or you confirmed the event took place, Vowd calls `settle_invoice` for each no-show: the bond lands on your node.
- Every hold is resolved at least 30 minutes before its deadline, so nothing ever expires on its own.

## Running it well

- One channel carries up to 125 pending payments per direction; Vowd keeps at most 100 holds live on your node by default, and can open a second channel for a larger event.
- Restart your node only when no hold is live; Vowd shows the live count on every event dashboard.
- No node yet? Choose fallback mode: Vowd's hub receives the holds and forwards each forfeit to you (custodial for forfeits, and marked so).

## On mainnet

Vowd's mainnet site works the same way with real CKB: Vowd invites each host, and every host receives on a mainnet node they connect with the same steps.
The probe hold invoice is a mainnet one (`fibb`), so a testnet node is refused with a plain message, and the node needs the same on-chain balance as on testnet (a node with 110 CKB could not accept a channel; 210 CKB was enough).
