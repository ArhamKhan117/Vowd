# Vowd

Refundable RSVP bonds for free events on the Fiber Network (CKB testnet): "held, not charged".
A guest locks a bond as a Fiber hold invoice from a browser node (fiber-js) unlocked by a passkey.
Check-in cancels the hold (nothing moves); a no-show's hold is settled to the host after end plus grace; freed seats go to the waitlist.

## Architecture

- Next.js 16 app (`src/app`): guest pages, host console, door scanner, signed attendance log, thin API routes over `src/lib/server/services`.
- Worker (`src/worker`, tsx): poller, deadline guard, settlement, quorum decisions, waitlist, reminders, treasury gifts, Luma sync, judge event, purge; reconciles every hold from node state on start.
- SQLite (better-sqlite3, WAL) shared by both processes; schema in `src/lib/server/db/migrations.ts`.
- Our own fnn v0.10.1 hub and demo "host node" (`.fiber/`, `scripts/nodes`); guests run fiber-js 0.10.1 in the page.
- Core invariant in `src/lib/server/services/holds.ts`: guarded transitions; a hash with a check-in is never settled. A scan after doors close is an `admitted_late` RSVP with a `late_admits` row (never a check-in) and settles via `requestLateSettle`.
- Hold timing in `src/lib/shared/timing.ts`; the page pins `tlc_expiry_limit` so the hold window is exact.
- `FIBER_MODE=sim` swaps real nodes for `scripts/sim-fiber.ts` (port 41002) and labels the UI SIMULATED.
- `FIBER_MODE=mainnet` is a separate capped, invite-only deployment (`/opt/vowd-mainnet`, ports 41030-41033); network values live in `src/lib/shared/network.ts`, limits in `services/network-limits.ts`; pages read the network at build time (`NEXT_PUBLIC_VOWD_FIBER_MODE`).
- Watchtower: guest nodes stream channel states (`standalone_watchtower_rpc_url`) to the gateway `src/watchtower/main.ts` (per-wallet token in the URL, hub-channel check, per-channel ownership; `lib/server/watchtower/gateway.ts`), which forwards to a watchtower-only fnn on the receiving server (testnet 41025, mainnet 41035).
- Wallet recovery (`services/wallet-recovery.ts`): the passkey salt is backed up by credential id; a cleared browser restores the same wallet (discoverable passkey), reports its channel "lost", the hub force-closes it, Vowd's watchtower settles the share to its own key after one epoch, and `jobs/watchtower-payouts.ts` forwards it to the guest (WATCHTOWER_KEY_FILE, exported by `scripts/deploy/export-watchtower-key.ts`).
- Domains: `vowd.online` (testnet) and `mainnet.vowd.online` on Vercel, DNS on Cloudflare (DNS only, no proxy); `www` redirects to the apex; mainnet email goes through Resend from `tickets@mail.vowd.online` (key in `keys/resend.key` and the mainnet `.env` only; testnet stays on the dev mailbox); the backends' `VOWD_PUBLIC_URL` and `VOWD_NETWORK_LINKS` (also on both Vercel projects) name them.
- For AI agents: `/llms.txt`, `/llms-full.txt` (built from README, SECURITY.md and docs/hosts.md), `/sitemap.xml`, `/robots.txt`, and a read-only MCP server at `/api/mcp` (`services/mcp.ts`, stateless JSON-RPC); their facts live in `src/lib/shared/project-facts.ts`, so keep it in step with the README.
- Brand: `tools/make_readme_art.py` (Pillow) draws the logo, favicon, `public/brand/*.svg` and `assets/readme/*.png` from the `--color-brand-*` tokens in `globals.css`; rerun it after a token change. The landing and console pictures live in `public/landing/`.
- Front end: the palette is monochrome with status tones, in `globals.css` as Tailwind tokens and as plain names (`--ground`, `--panel`, `--ink`...) for `components/landing/landing.css` and `components/shell/console.css` (scoped under `.vc`); dark is the default (`[data-theme]` on `<html>`, set before paint by `components/shell/theme.tsx`); never hex in components (exceptions: the ticket QR tile's white and the landing hero's fixed chart strokes). Route groups: `app/(landing)`, `app/(site)` (shared header and footer, `site-chrome.tsx`), `app/host/(console)` (`host-shell.tsx`). Console figures come from one `GET /api/host/summary`; on testnet a host with no events sees labelled sample data from `components/host/demo-data.ts`.
- Event rules beyond the basics: approvals (`requested`), trusted waiver (`waived`, record per wallet), partial forfeits (two holds per RSVP, `holds.part` share/rest), destinations (`holds.destination_id`), stablecoin bonds (`events.bond_asset`, `shared/assets.ts`), Spore badges (`ckb/badge-chain.ts`) or, on testnet with `VOWD_BADGE_KIND=sorus`, Sorus badges (`ckb/sorus-badge-chain.ts`).

## Commands

- `npm run local` (sim, no setup) or `npm run local -- --testnet`; app on 41000.
- `npm run nodes:setup|biscuit|start|stop|status`, `npm run faucet`, `scripts/nodes/open-host-channel.ts`.
- `npm test`, `npm run lint`, `npm run typecheck`, `npm run verify` (checks every README claim against a running app).
- Testnet runs: `npm run e2e:stack`, then `npm run e2e`, `e2e:full`, `e2e:ui`, `e2e:judge`, `scripts/e2e/drills.ts crash|offline`.
- Local extra nodes: `scripts/nodes/dest-node.ts` (41034/41035) and `scripts/nodes/usd-nodes.ts` (stablecoin hub and receiver, 41030-41033); vUSD tooling in `scripts/nodes/stablecoin.ts`.
- Mainnet ops: `scripts/deploy/make-mainnet.ts`, `deploy/mainnet-bootstrap.sh`, `scripts/deploy/mainnet-ops.ts`, `scripts/deploy/connect-host-node.ts`, `update-backend.sh ... mainnet`, `scripts/e2e/mainnet-boot.ts`, `scripts/e2e/mainnet-journey.ts` (real CKB); `npm run mail:check` for Resend.
- Watchtower: `make-receiver.ts --watchtower` builds its node kit; `scripts/e2e/watchtower-drill.ts setup|start|run|stop` stages a real cheat on testnet with a debug fnn build (its dev RPC submits an old commitment).
- Ops: `npm run sessions`, `npm run metrics`, `npm run host-link <email>`; deploy kit in `deploy/`.
- Hosted: pages on Vercel (`vowd-rsvp`, rewrites `/api` and `/auth` to `VOWD_BACKEND_ORIGIN`), app + hub on a GCP VM under systemd, Vowd's receiving node on a separate VM (`deploy/README.md`, `deploy/receiver-bootstrap.sh`).
- `npm run verify:fiber` checks the on-chain Fiber scripts and the fnn binary; `scripts/e2e/drills.ts crash|offline|codes|quorum|late`; `scripts/e2e/live-check.ts <url>` against a deployment.

## Traps

- Only ports 41000-41099; never kill processes you did not start; node PIDs live in `.fiber/<node>/fnn.pid`.
- Never restart fnn while a hold is live (hold crash recovery is unmerged upstream); `nodes:stop` refuses.
- Ubuntu's unattended upgrades restart services through needrestart (it restarted all four receiving-server nodes on 2026-12-15); the servers carry `/etc/needrestart/conf.d/50-vowd.conf` (list only), set by the bootstrap scripts.
- fnn `update_channel` refuses private channels: set fee and `tlc_expiry_delta` in `open_channel`.
- Host-node hold invoices need `allow_trampoline_routing: true`, or fnn rejects the guest's hop hint.
- `AwaitingChannelReady` contains "ChannelReady": compare `state_name` exactly.
- Resolved TLCs linger in `pending_tlcs` as `RemoveAckConfirmed`: count only live ones.
- A successful `settle_invoice` is final even if the invoice still reads `Received` (payer offline).
- The hub's auto-accept minimum is compared with the guest's funding net of its ~100 CKB reserve.
- fnn YAML: parse templates with the failsafe schema or 0x-hex hashes turn into numbers.
- The passkey wallet's PRF salt and credential id live in localStorage (@fiber-pay/sdk) and channel state in IndexedDB; recovery needs the salt backup at Vowd and the watchtower holding the channel (channels from before 15 Dec 2026 cannot be recovered).
- fnn's watchtower pays a normal-close settlement to its OWN key (only a revocation pays the guest's prepared output): the payouts job forwards it, matching closed channels (`list_channels` hides them without `include_closed`).
- A watched commitment with a TLC still in it settles only after that TLC's expiry (hours); fnn force-closes a guest channel near expiry when a settled hold was never acknowledged (guest offline).
- The README tests badge and SECURITY.md's count are kept in step by hand (verify checks only SECURITY.md).
- Server modules never go to the browser (ESLint enforces it); preimages are sealed and never logged.
- Each hold records its receiving node (URL, pubkey, sealed token; migration 11) and resolves there; switching a host's node is still refused while holds are live, and a retired Vowd node's private URL must stay in `VOWD_TRUSTED_NODE_RPC_URLS`.
- A migration that rebuilds a table sets `rebuildsTables` (see migration 4); back up the VM database before deploying one.
- Luma: API needs Luma Plus, has no check-in call; `LUMA_API_URL` may only be overridden with a loopback address (tests' fake).
- Rate limits read the client address only from `VOWD_TRUSTED_PROXY_HEADER`; bodies are capped at 64 KB by `readJson`.
- The ticket stream URL carries a read-only stream token, never the RSVP secret.
- Deploy Vercel only from a copy of publishable files or with `.vercelignore` intact; Vercel holds no secrets.
- `next dev` rewrites `tsconfig.json` and `next-env.d.ts`; remove stray `.next-*` entries.
- Secrets live in `.env` and `keys/` (git-ignored); never print them.
- Docs: one sentence per line in long Markdown; never use the em dash.
- `scripts/check-banned-terms.ts` greps tracked files (and `.next` with `--build`) for the git-ignored term lists in `internal/*-terms.txt`; never write those terms into a tracked file. A local pre-commit hook runs it.
- Every `INSERT INTO holds` sets `destination_id` and `part`; code that needs "the" hold of an RSVP uses `latestHold` (the primary part), never `ORDER BY attempt DESC LIMIT 1`.
- A stablecoin bond's `bond_shannons` is in the token's base units; never route a CKB bond over a UDT channel or the reverse.
- `new_invoice` needs the network's `currency` (`networkInfo(mode).invoiceCurrency`: Fibb on mainnet); fnn refuses any other.
- fiber-js refuses to start when its standalone watchtower is unreachable: the wallet checks `/health` first and starts without it.
- A node accepting a channel needs its contribution plus a 61 CKB change cell on chain (a 110 CKB receiver could not accept a 100 CKB share).
- Mainnet config refuses demo hosts, a public dev mailbox and an empty `VOWD_HOST_ALLOWLIST`; no network limit may ever block a release or settlement.
