<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/hero-light.png">
    <img src="assets/readme/hero-light.png" alt="Vowd: held, not charged. Refundable RSVP bonds on the Fiber Network." width="960">
  </picture>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Fiber%20testnet-live-1f3560" alt="Fiber testnet: live">
  <img src="https://img.shields.io/badge/Fiber%20mainnet-tested%20end%20to%20end-e9a23b" alt="Fiber mainnet: tested end to end">
  <img src="https://img.shields.io/badge/watchtower-on-1f3560" alt="Watchtower: on">
  <img src="https://img.shields.io/badge/tests-649%20passing-2e7d32" alt="Tests: 649 passing">
  <img src="https://img.shields.io/badge/fnn-v0.10.1-1b2a4a" alt="fnn v0.10.1">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-555555" alt="Licence: MIT"></a>
</p>

**Held, not charged.**
Vowd gives free events refundable RSVP bonds on the [Fiber Network](https://github.com/nervosnetwork/fiber) (CKB).
A guest reserves a seat by locking a small bond as a Fiber hold invoice, from a wallet that runs inside their own browser and unlocks with a passkey.
At the door the host scans the guest in, the hold is cancelled at once, and nothing moves.
A no-show's hold goes to the host after a grace period, and a seat released in time goes to the waitlist.
The host gets a headcount they can plan around and a signed attendance log they can show a sponsor or a grant committee.

| | |
|---|---|
| **Testnet** | https://vowd.online, live with test CKB |
| **Mainnet** | https://mainnet.vowd.online, live with real CKB and tested end to end; invite only while it grows |
| **Judge event** | https://vowd.online/e/judge-demo, always open; its holds are returned automatically after 2 hours |
| **Device check** | https://vowd.online/check tells any browser whether it can run the wallet |
| **How it runs** | `/how-it-runs` on each site, linked from the banner on every public page and from the host console's footer |
| **Source** | https://github.com/ArhamKhan117/Vowd, open source under the [MIT licence](LICENSE) |
| **Demo video** | https://youtu.be/295sLaY3WO0, five minutes: the host side on testnet, then a real guest run on CKB mainnet |
| **On-chain proofs** | [docs/onchain-proofs.md](docs/onchain-proofs.md): every real transaction behind the demo and the drills, on the CKB explorer |
| **X** | https://x.com/UseVowd |
| **For AI agents** | https://vowd.online/llms.txt (a map of the project), [`/llms-full.txt`](https://vowd.online/llms-full.txt) (all docs in one file), and a read-only MCP server at `https://vowd.online/api/mcp` |

Desktop Chrome works best for the guest wallet; hosts and the door scanner work on any phone (see [Known limits](#known-limits)).

### For AI agents and reviewers

- **MCP server:** `claude mcp add --transport http vowd https://vowd.online/api/mcp`.
  Seven read-only tools, no sign-in: `vowd_overview`, `list_open_events`, `get_event`, `get_attendance_log` (signed log and whether it verifies), `network_status`, `onchain_proofs` and `judge_walkthrough`.
  The mainnet site serves the same server at `https://mainnet.vowd.online/api/mcp`.
- **Public API:** `GET /api/health`, `/api/public/feed`, `/api/events/{slug}`, `/api/log/{slug}` and `/api/hub-info` answer without sign-in on both sites.
- **Machine-readable pages:** `/llms.txt`, `/llms-full.txt`, `/sitemap.xml` and `/robots.txt` on both sites; [AGENTS.md](AGENTS.md) is the guide for coding agents.
- **Check the claims:** `npm run verify -- --base https://vowd.online --skip-tests --ui` checks every claim in this README against the live site, including a real-browser hold and release.

## Try it

Local run with no Docker (Node 22 or later):

```bash
git clone https://github.com/ArhamKhan117/Vowd.git && cd Vowd
npm install
npm run local
```

That starts the app on http://localhost:41000 with a simulated Fiber network (marked SIMULATED on every page), the worker and the seeded judge event.
To run against Fiber testnet with your own nodes, follow [Local testnet](deploy/README.md#local-testnet).

## How a seat works

<p align="center">
  <img src="assets/readme/pipeline.png" alt="How one seat works: the guest's browser reserves with a passkey wallet and pays a hold invoice; the hold sits on the host's node, guarded by the deadline guard and the watchtower; a check-in cancels it, a no-show's is settled, and every outcome goes to the signed log." width="960">
</p>

## Walkthrough

As a guest (`/e/judge-demo`):

| Step | What you do | What you see |
|---|---|---|
| 1 | Answer "If your plans change, will you release your seat?", enter a name and email, tap **Reserve with a 100 CKB hold**. | One passkey prompt. |
| 2 | Nothing: a Fiber node starts inside the page, Vowd's treasury sends it test CKB, and it opens a private channel to Vowd's hub. | Each step with its real result: the node key, the funding transaction, the channel state, and a timer (two to three and a half minutes on the hosted site). |
| 3 | Nothing: the page locks a 100 CKB hold. | "Holding 100 CKB for your seat", the payment hash, and the receiving node's invoice moving from Open to Received. |
| 4 | Open your ticket. | **Held**, a QR signed by your ticket key, the release cutoff and "Worst case, your hold comes back on its own". |
| 5 | Check in: on the judge event type the venue code into the ticket; at a real event the host scans the QR. | **Released in N ms. Nothing moved. Fee 0.** with your channel balance before and after. |
| 6 | Reserve a second event in the same browser. | One tap: no funding and no new channel, held in about 5 seconds. |
| 7 | Open **My RSVPs** (`/me`). | Every ticket this browser holds, its status and bond, and how much CKB is locked versus spendable, without starting the wallet. |

As a host (`/host`):

| Step | What you do |
|---|---|
| 1 | Sign in by email link (or "Try as a demo host (no email)" on the testnet site) and, under **Settings**, pick a receiving node: your own node with an invoice-only token, Vowd's receiving node for demo accounts, or fallback mode (custodial for forfeits, and marked so). |
| 2 | Create an event: title, time, place or call link, seats, bond with its cost basis, release cutoff and grace, plus any of the rules below. |
| 3 | Share the link, or connect Luma to see live which Luma registrants hold a bonded seat. |
| 4 | Watch the console: the **Overview** shows bonds held now, check-ins, RSVPs per week, the show-up rate, what is coming up and what needs your attention; each event's dashboard lists every hold with its payment hash, status, TLC expiry and guard time, updating live. |
| 5 | From **Door check**, create a door link for each phone at the door, open it there and scan tickets or check guests in by name; online events show a rotating 6-digit code. |
| 6 | After the event, no-show holds are kept at end plus grace (only if anyone checked in or you confirmed the event took place). Download the CSV, share the signed log at `/log/<event>`, and repeat the event weekly, every two weeks or monthly. |

## What hosts get

- **Refundable bonds:** a check-in releases the hold in about a second, with nothing moved and no fee.
- **A self-filling waitlist:** a seat released before the cutoff is offered to the next person for two hours.
- **Event rules:** minimum seats by a decision time (short of it, the event is cancelled and every hold released), doors close with a full or partial forfeit for late guests, approval of each guest, and trusted guests who skip the bond (the record belongs to the passkey wallet, never to an email).
- **Kept bonds go where the host chooses:** their own node or another registered Fiber node, for example a charity's, picked per event.
- **Stablecoin bonds:** a dollar stablecoin over its own Fiber channel, behaving exactly like a CKB bond.
- **Attendance badges:** a checked-in guest can collect an on-chain Spore badge in their own wallet.
- **Social proof and series:** opt-in first names ("Ada, Grace and 9 others hold a seat"), and repeats up to 12 times that keep their local time across daylight saving changes.
- **Luma alongside:** with a Luma Plus key the dashboard shows who is on Luma, who holds a bonded seat on Vowd, and who is on both; a guest CSV works without it.
- **Proof and door tools:** a public signed, hash-chained log of every outcome plus a CSV export; QR scanning, check-in by name and rotating codes for online sessions on any phone.
- **Guests protected:** Vowd's watchtower guards each guest's channel after their page closes, and the passkey restores the same wallet after a cleared browser.

## Judges' guide

| Criterion | Where to look |
|---|---|
| Functional completeness | The judge event end to end (`/e/judge-demo`): reserve, wallet, hold, check-in, release. `scripts/e2e/testnet-journey.ts` and `scripts/e2e/ui-testnet.ts` run the whole loop on testnet, including a no-show kept at end plus grace, and `scripts/e2e/mainnet-journey.ts` ran it with real CKB on mainnet. |
| User flow and experience | First RSVP: two taps and one passkey prompt, two to three and a half minutes to a held seat (most of it the on-chain channel). Second RSVP: one tap, about 5 seconds. The setup screen shows each real step with its result. |
| Relevance to Fiber and CKB | A release is a cancelled hold invoice: nothing moves and no fee is charged. Browser nodes report to a watchtower built on fnn's own standalone watchtower, which caught a staged cheat on testnet. The ticket shows the payment hash, the receiving node's invoice status and the RPC it came from. |
| Technical soundness | Pinned hold windows (`src/lib/shared/timing.ts`), a guarded state machine where a checked-in hash is never settled (`src/lib/server/services/holds.ts`), the deadline guard, startup reconciliation, and testnet drills (`scripts/e2e/drills.ts`, `watchtower-drill.ts`, `recovery-drill.ts`). See [`SECURITY.md`](SECURITY.md). |
| User friendliness | No seed phrase and no wallet app: a passkey unlocks a wallet that runs in the page, and restores it after a cleared browser. Plain words on every screen. `/check` tells a visitor whether their browser can run it. |
| Market viability | The host pays and guests never do; the signed attendance log answers "how was that figure recorded". Vowd runs next to Luma with a live guest match. |
| Documentation quality | This README, `/how-it-runs` on each site, [`SECURITY.md`](SECURITY.md), [`docs/hosts.md`](docs/hosts.md), [`deploy/README.md`](deploy/README.md), and `npm run verify`, which checks the README's claims against the running system. |
| Practical usefulness | Door scanner on any phone, rotating codes for online sessions, minimum seats, doors close, recurring series, CSV export, waitlist offers, reminders, and the public signed log. |
| Potential for further development | See the [roadmap](#roadmap). |

## Measured results

On Fiber testnet (fnn v0.10.1, desktop Chrome):

| What | Result |
|---|---|
| Pinned window | Hub-reported TLC expiry equals lock time plus `final_expiry_delta` plus exactly 4 hours. |
| Hold reaches the receiving node | 1.1 to 1.2 seconds after `send_payment`. |
| Door release | `cancel_invoice` 13 ms; the guest's node sees it 0.3 to 0.4 s after the scan; on screen 0.85 to 1.04 s locally and 1.7 to 3.4 s on the hosted site. |
| Guest offline at the door | Released at once on the receiving node; the reopened browser shows it about 0.5 s after restart. |
| Worker killed before a no-show settle | Nothing settled while it was down; on restart "Rebuilt 2 holds from node state", then settled. |
| Hold left until its deadline | The guard returned it 29 minutes before Fiber's own fail-back point. |
| Minimum seats | An event short of its minimum was cancelled at its decision time; the guest's node saw the release 4 s later. |
| Doors close | A scan before released at once; a scan after admitted the guest and the hold was kept 14 s after the end. |
| Approve each guest | A decline reached the guest's node as released 4.2 s later; an unanswered request was released at its decision time. |
| Partial forfeit (50%) | A late arrival's rest was released at the door in about half a second; at the end the share was kept. |
| Trusted guest | A wallet with two check-ins reserved with no hold; a waived no-show paid the bond at their next event. |
| Kept bond to another node | A no-show's 10 CKB settled on the destination node, and exactly 10 CKB moved to it. |
| Stablecoin bond | Channel ready in about 150 s; a 5-dollar hold released in under 1.2 s; a no-show's 5 reached the receiver 12 s after the end. |
| Attendance badge | Minted into the guest's wallet 60 to 76 s after the tap. |
| Watchtower | A revoked channel state broadcast while the guest was offline was claimed for the guest within a minute and a half, in two runs out of two: the whole 349.99 CKB channel each time ([cheat](https://testnet.explorer.nervos.org/transaction/0x104539c91be44766123a686ee60bb41d254e9f1a536db5a47af17bf9ae1c765e), [claim](https://testnet.explorer.nervos.org/transaction/0x92bc31f96d6233341e8201729884b4778be2c8baa7e490f07f0e94923ecc4d78)). |
| Wallet recovery | After the browser's data was cleared, the passkey rebuilt the same wallet (same node key) in about 6 seconds and Vowd's hub closed its old channel on chain; four hours later the watchtower settled the guest's whole share (499.99998905 CKB) and Vowd forwarded it to the guest's own address; the guest then held a new seat with that money, on a new channel and with no second gift (`scripts/e2e/recovery-drill.ts`). |

On Fiber mainnet, with real CKB (`scripts/e2e/mainnet-journey.ts`, fresh guests through the public site):

| What | Result |
|---|---|
| First-time setup | Treasury gift, channel to the hub and a 10 CKB bond held 3.4 minutes after the first tap. |
| Door release | "Released in 290 ms. Nothing moved. Fee 0." on the guest's screen 1.3 s after the scan. |
| Attendance badge | Minted on mainnet 2 minutes after the tap ([on the explorer](https://explorer.nervos.org/dob-info/0xf1f9fb9cee054c2145172fb821cc44a5c0f371278e6a51a5360bb75bf7cc0c92/0x21723b1e287d1468cb15ff58ee43bc14a9669cd269b42ac5283ad1cebc253e95)). |
| No-show | The 10 CKB bond was kept by the host 36 s after the end. |
| Watchtower | A new guest's channel was registered with the mainnet watchtower before their bond was released ("Released in 392 ms"). |
| Wallet recovery | After the browser's data was cleared, the passkey rebuilt the same wallet and the hub closed its old channel; 4 hours 15 minutes later the watchtower settled the guest's share and Vowd forwarded 149.99998905 CKB to the guest ([payout](https://explorer.nervos.org/transaction/0xc0f5fe562d4acaec1ff8f1d342669c76c0f92863b785b991a5e44dcdddc19d43)); the guest then held a new seat with that money, on a new channel and with no second gift. |

## How it uses Fiber

Vowd runs its own fnn v0.10.1 hub, receiving node and watchtower node, and guests run fiber-js 0.10.1 in the page, so every node is on one version; it does not use the hosted LSP, which needs v0.11.

| Step | Fiber call | What happens |
|---|---|---|
| **Lock** | `new_invoice` (payment hash only) | The backend makes a 32-byte preimage, seals it (AES-256-GCM) and stores it before asking the receiving node for a hold invoice on its SHA-256 hash. The guest's browser node pays it through Vowd's hub with a last-hop hint and a pinned `tlc_expiry_limit`, so the hold window is exact rather than a random 4 hours to 14 days. |
| **Release** | `cancel_invoice` | The TLC fails back to the guest; nothing moves and no fee is charged. |
| **Kept** | `settle_invoice` | After end plus grace. A guest admitted after the doors closed is settled through its own guarded path, never through a check-in. If the guest is offline, the hub fronts the amount and collects when their browser next opens. |
| **Minimum seats** | `cancel_invoice` | At the decision time an event short of its minimum is cancelled and every hold released. |
| **Partial forfeits** | two hold invoices | A hold invoice is all or nothing, so a bond with a late share is two invoices paid one after the other; if either fails, the other is cancelled. |
| **Stablecoin bonds** | `udt_type_script` | The invoice carries the stablecoin's type script and is paid over a UDT channel next to the guest's CKB channel. |
| **Badges** | Spore (DOB) | One Spore per checked-in guest, in one cluster per event; the transaction is stored before it is broadcast, so a crash never mints twice. On testnet, `VOWD_BADGE_KIND=sorus` gives new events [Sorus](https://github.com/LusoCryptoLabs/sorus) badges instead: no CKB locked for a badge, and a guest cannot give theirs away. |
| **Deadline guard** | `pending_tlcs` | fnn fails a held TLC back at its expiry minus about 161 minutes; Vowd reads the real expiry and resolves every hold at least 30 minutes earlier. |
| **Reconciliation** | `get_invoice` | On every start the worker rebuilds each hold from node state before any job runs. |
| **Watchtower** | `standalone_watchtower_rpc_url` | Each browser node streams its channel states to Vowd's watchtower, which claims the channel for the guest if an old state is published. |

The timing rules are in [`src/lib/shared/timing.ts`](src/lib/shared/timing.ts) and the hold state machine in [`src/lib/server/services/holds.ts`](src/lib/server/services/holds.ts).

### Custody

In the default mode the host's own Fiber node receives the holds, through a private channel from Vowd's hub funded on the hub's side.
Vowd's backend holds the preimages and an invoice-only Biscuit token for the receiving node: it can create, read, cancel and settle invoices and read node info, and fnn refuses channel, payment and peer calls.
Vowd never holds bonds or forfeits in this mode.
Stated openly: because the backend keeps the preimages it could settle a guest who checked in, but that money could only go to the host; the state machine never settles a hash with a check-in, check-ins carry the guest's signature, and every outcome is appended to a public hash-chained log signed with Vowd's Ed25519 key.

Fallback mode (for hosts without a node) makes Vowd's hub the receiver; forfeits pass through Vowd and are marked custodial.
When Vowd's watchtower settles a closed channel for a guest (rather than punishing a cheat), fnn pays that share to the watchtower's own wallet; Vowd forwards it to the guest's address automatically, so for that hop Vowd briefly holds it.
[`docs/hosts.md`](docs/hosts.md) explains how a host runs and connects their own node, with a tested setup kit for a fresh Ubuntu server.

## Built for reliability

- **A watchtower guards each channel.** A guest's wallet runs in a browser tab, so nobody watches its channel once the tab closes.
  Each node reports every channel state to Vowd's watchtower (fnn's own, on a server apart from the hub) through a gateway that accepts only channels Vowd's hub really has and lets each wallet change only its own.
  If anyone publishes an old channel state, the watchtower claims the whole channel for the guest.
- **Wallets survive a cleared browser.** The wallet's keys come from the passkey plus a salt; Vowd backs up the salt (not secret on its own), so a browser with no data restores the same wallet from the passkey.
  Vowd's hub then closes the old channel, the watchtower settles the guest's share after Fiber's delay (about four hours), and Vowd forwards it to the wallet, which opens a new channel with it.
  Channels opened before the watchtower existed cannot be brought back this way.
- **Every hold resolves before its deadline.** The deadline guard returns any hold still open 30 minutes before Fiber's fail-back point.
- **Restart-safe.** The worker rebuilds each hold from node state on every start, and the servers install security updates without restarting services.
- **Capacity with a margin.** Fiber allows 125 pending payments per channel direction; Vowd keeps up to 100 live holds per receiving node by default and routes each hold over the channel with the most free balance.
- **Gentle on nodes.** Every node call goes through a limit of 8 concurrent requests with backoff; holds in transition are polled every 2 seconds and steady ones every 30.
- **A connection that goes silent.** If a guest's node stays connected but stops answering during a release, fnn's hub closes that channel on chain after 30 seconds (Fiber's own rule); the release stands and the guest's money returns to them.
  A guest who is simply offline is unaffected.

A note for testers: when a hold is released, the browser console shows one line from fiber-js, "Payment failed ... InvoiceCancelled"; inside its Web Worker the library reports a cancelled payment as failed, and it means the release worked.

## Testnet and mainnet

The same code runs on both networks; every network-specific value (invoice and address prefixes, genesis hash, CKB RPC, explorer) lives in [`src/lib/shared/network.ts`](src/lib/shared/network.ts), and a switch in the header moves between the two sites.

| | Testnet | Mainnet |
|---|---|---|
| Site | https://vowd.online | https://mainnet.vowd.online |
| Money | test CKB from Vowd's treasury | real CKB, sponsored by Vowd's treasury (about 6,450 CKB at launch) |
| Hosts | anyone, plus demo host accounts | invited hosts, every event behind its invite link |
| Limits | none beyond Fiber's | bonds up to 20 CKB, events up to 10 seats, 10 live holds, a fixed gift budget, one pause switch |
| Stablecoin bonds | vUSD, a test token standing in for Stable++ RUSD (whose testnet faucet was failing its own claims on chain in December 2026) | not offered yet |
| Attendance badges | real Spores, test CKB | real Spores, real CKB, up to five per event |
| Watchtower | on | on |
| Wallet recovery | on | on |
| Status | live since 13 December 2026 | live and tested end to end since 15 December 2026 |

The mainnet site refuses to start with demo host accounts, a public dev mailbox or no host allowlist.
`npm run verify:fiber:mainnet` checks the mainnet Fiber scripts against their official deployment record; on mainnet they can be upgraded only by a multisig.

## Known limits

- On phones the guest wallet has run in Android Chrome and iPhone WebKit emulation; hosts' pages and the door scanner work on any phone.
- A first RSVP takes two to three and a half minutes, most of it the guest's channel opening on chain; later RSVPs take about 5 seconds.
- Each guest channel sets aside 100 CKB of the guest's side (181 CKB for a stablecoin channel); the wallet shows it, and it returns when the channel closes.
- A guest can lock up to 72 hours before an event, and an event lasts at most 24 hours.
  On testnet a hold locked 70 hours ahead outlived the event's end plus grace by 7.7 hours on the receiving node, and a door scan released it in about 2 seconds.
- Vowd never restarts a Fiber node while a hold is live, because fnn v0.10.1 does not recover held TLCs across a restart.
- Vowd runs both the hub and the watchtower, so the watchtower protects guests from a broken or hacked hub, not from Vowd itself.
- Testnet stand-ins, marked where they appear: bond money is test CKB sent by Vowd's treasury (so Vowd reports who turned up, not how much a bond changes it); USD figures are labels over CKB; vUSD is Vowd's own test token; demo host accounts receive on a node Vowd operates; simulated mode (`npm run local`) says so on every page.
- Email: mainnet sends real email through Resend from `tickets@mail.vowd.online` (DKIM, SPF and DMARC set).
  Testnet keeps a dev mailbox at `/dev/mailbox`, so anyone can sign in as a demo host without email, and the site says so.
- Mainnet is invite only, with the limits in the table above.

## Architecture

<p align="center">
  <img src="assets/readme/repository.png" alt="What lives in the repository: the Next.js web app, the hold core in src/lib/server with one SQLite database, and the Fiber side with the watchtower gateway, payouts, node scripts and deploy kit." width="960">
</p>

| Part | What it is |
|---|---|
| Web | Next.js 16 (App Router) with React 19; route handlers stay thin over services in `src/lib/server/services`. |
| Worker | A second Node process (`src/worker`): polling, the deadline guard, settlement, minimum-seat decisions, waitlist offers, reminders, treasury gifts, Luma sync, watchtower payouts and reconciliation. |
| Database | SQLite in WAL mode via better-sqlite3; no database server. |
| Fiber | Vowd's own fnn v0.10.1 hub, a receiving node and a watchtower node; guests run fiber-js 0.10.1 in the page. |
| Watchtower | fnn's own watchtower in a node with no channels, behind a small gateway (`src/watchtower`) that keeps each guest's watches separate. |
| Isolation | Every page is served with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`, which the browser node needs. |

<p align="center">
  <img src="assets/readme/tree.png" alt="The repository at a glance: an annotated file tree; the banded files in src/lib/server are where a reviewer should start, because they can move money." width="960">
</p>

## Tests and verification

```bash
npm test               # unit, API, job and feature tests on the Fiber simulator with a controllable clock
npm run lint
npm run typecheck
npm run verify         # runs everything above, then checks this README's claims against the running app
npm run verify:fiber   # checks the on-chain Fiber scripts and the fnn binary against their official sources
```

The current test count is in [`SECURITY.md`](SECURITY.md), and `npm run verify` checks that it matches the suite.

Vowd deploys no contracts of its own: a bond is a Fiber hold invoice, so the only on-chain code involved is Fiber's FundingLock, CommitmentLock and their auth library.
`npm run verify:fiber` checks them on live testnet against the official record in `nervosnetwork/fiber-scripts` (and `verify:fiber:mainnet` on mainnet): our nodes and the browser node name the same scripts, each resolves to exactly one live code cell matching its recorded hash and reproducible-build checksum, and the local `fnn` is byte-identical to the official v0.10.1 release.
The scripts can be upgraded by a single key on testnet and by a multisig on mainnet, a trust assumption of Fiber.

Real-network runs:

| Script | What it runs |
|---|---|
| `scripts/e2e/testnet-journey.ts` | The real API, worker and browser nodes: host sign-in, RSVP, gift, channel, lock, door scan, a no-show settled, the signed log and CSV. |
| `scripts/e2e/drills.ts` | Failure and rule drills: `crash`, `offline`, `codes`, `quorum`, `late`, `approval`, `trusted`, `partial`, `destination`, `stablecoin`, `badge`. |
| `scripts/e2e/watchtower-drill.ts` | A debug fnn build broadcasts a revoked state while the guest is offline; the watchtower must claim the channel. |
| `scripts/e2e/recovery-drill.ts` | Clears a guest's browser, restores the wallet from the passkey, and waits for the old channel's money to come back. |
| `scripts/e2e/live-check.ts` | A host and a waiting guest against a hosted deployment. |
| `scripts/e2e/mainnet-journey.ts` | Real guests through the mainnet site with real CKB. |

## Hosting

No Docker: pages on Vercel, which forwards `/api` and `/auth` to one small Linux server running the API, the worker, Vowd's hub and the watchtower gateway behind Caddy (automatic TLS); the receiving node and the watchtower node run on a second server only the app server can reach.
Mainnet runs beside testnet on the same two servers with its own directory, ports, database and keys.
[`deploy/README.md`](deploy/README.md) has the local testnet setup, the server steps, the systemd units and the Caddyfile.

## Privacy

- Guests give a name and an email; the public attendance log shows only ticket ids and payment hashes.
- First names appear to other guests only for guests who opt in, and disappear when their seat ends.
- A guest's name and email are deleted 90 days after their last event, or on request with `npx tsx scripts/delete-guest.ts <email>`.
- Preimages, receiving-node tokens, Luma keys and code secrets are encrypted at rest; the ticket stream URL never carries the RSVP secret.

## Roadmap

| Next | Why |
|---|---|
| Guests choosing their own watchtower | So the one guarding a guest is not run by Vowd. |
| Bonds from a Lightning wallet or mobile money | Through Fiber's cross-chain hub, for guests without CKB. |
| Stablecoin bonds on mainnet (USDI) | Vowd's asset registry already knows it. |
| Mirroring check-ins into Luma | Once Luma's API offers a check-in call. |
| Appointment deposits | The same hold for tutors, clinics and barbers. |
| Mainnet open to every host | Once invited hosts have run their events. |

## Licence

MIT.
Third-party packages keep their own licences: `@nervosnetwork/fiber-js` (MIT), `@fiber-pay/sdk` (MIT, used for the passkey credential provider), `@ckb-ccc/core` and `@ckb-ccc/spore` (MIT), `ws` (MIT), `jsqr` (Apache-2.0), `qrcode.react` (ISC), Next.js (MIT).
