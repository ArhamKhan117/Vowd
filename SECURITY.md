# Security

Vowd moves real Fiber payments on testnet and, in a small capped demo, on mainnet, so its design starts from one rule: a guest who shows up never loses their bond, and Vowd never holds a guest's money.
This page describes how that is enforced and how it is checked.

## Custody

- In the default mode a bond is a hold invoice on the host's own receiving node.
  The guest's browser pays it over a private channel through Vowd's hub, and the money stays locked in the guest's channel until the hold is released or kept.
- Vowd's server holds each hold's preimage (sealed at rest) and an invoice-only Biscuit token for the receiving node.
  With that token it can create, read, cancel and settle invoices and read node info; fnn refuses channel, payment and peer methods.
- Fallback mode, where Vowd's hub receives the holds and forwards kept ones to the host, is custodial for forfeits and is marked wherever it is used.
  Stablecoin bonds are refused in fallback mode.
- A host may send kept bonds to another node (a destination); it is verified exactly like the host's own node, and every hold records the node it was created on and resolves only there.

## The core invariant

- A payment hash with a recorded check-in is never settled.
  Every hold moves through guarded state transitions in `src/lib/server/services/holds.ts`; a check-in and a settle cannot both win, and race tests cover the edges.
- With a partial forfeit a bond is two hold invoices; a late arrival settles only the share, and if either payment fails or is released the other is released too.
- A request on an approval event, and a declined or unanswered one, is never settled; a waived bond has no hold at all, and a waived no-show settles nothing.
- Every hold is resolved at least 30 minutes before Fiber's own fail-back point by a deadline guard, so nothing expires on its own.
- On every start the worker rebuilds each hold from node state before running any job; nodes are never restarted while a hold is live.
- Independent reviews of the server code found 14 issues, then 5 more in the minimum-seats, late-arrival and Luma work, then 11 more in the approval, trusted-guest, partial-forfeit, destination, stablecoin, badge and mainnet work; all are fixed and covered by regression tests.

## Keys and secrets

- Preimages, receiving-node tokens and other credentials are encrypted at rest with the server's secret box and never logged or sent to a browser.
- Secrets live in `.env` and `keys/`, which are git-ignored; `npm run verify` scans every tracked file for values from `.env`.
- The guest's wallet key is derived from a passkey (WebAuthn PRF) inside the browser; Vowd never sees it.
  The derivation also uses a random salt; Vowd backs it up by passkey credential id (it is not secret: the keys also need the passkey, which never leaves the guest's device), so a browser whose data was cleared rebuilds the same wallet from the passkey alone.
  The old channel's state is gone with the browser data, so the restored wallet asks Vowd's hub to close that channel on chain; the hub refuses unless that wallet's node is connected to it right now (only the holder of the node key can be) and no hold is live on it.
- The ticket stream URL carries a read-only stream token, never the RSVP secret.

## Network

- Vowd's receiving node runs on its own server, reachable only from the app server over a private network, with Biscuit auth on its RPC.
- A host's own node URL is user-supplied: every call to it re-checks the resolved address against private, loopback and mapped ranges and refuses redirects and oversized bodies.
- Pages are cross-origin isolated (COOP/COEP), framing is denied, and host actions require a CSRF token.
- Rate limits read the client address only from the configured trusted proxy header; request bodies are capped at 64 KB and live streams are capped per client.

## Mainnet

- Mainnet was tested end to end with real CKB on 15 and 16 December 2026: gifts, channels, bonds, a door release, a badge, a kept no-show, a channel registered with the mainnet watchtower, and a full wallet recovery.
- Mainnet is a separate deployment: its own database, treasury, hub, receiving node, units and site, so nothing it does can touch a testnet hold.
- The treasury, hub and receiving-node keys were generated on their servers and have never left them; the watchtower node's key was generated on the receiving server and is also held by the app server (mode 0600), which forwards the shares the watchtower settles.
- The app refuses to start on mainnet with demo host accounts, a public dev mailbox or an empty host allowlist.
- Every mainnet event is invite-only; bonds, seats, live holds and the treasury's total gifts are capped; `VOWD_PAUSED=1` stops anything new at once.
  None of these limits can block a release or a settlement.
- Attendance badges are off on mainnet unless explicitly enabled, because each costs real CKB; the demo enables them with a budget of about five badges and caps of five per event and six per day.
- Sorus badges (`VOWD_BADGE_KIND=sorus`) are testnet only: the app refuses to start with them on mainnet.
- The first real mainnet run found two bugs no test had covered, both fixed with regression tests before any guest used mainnet: hold invoices were created with the testnet currency code (fnn refuses it on mainnet), and the `/check` page started a testnet node on the mainnet site.

## Watchtower

- Guest nodes report every channel state to Vowd's watchtower, fnn's own watchtower in a node with no channels and only its watchtower and info RPC, on the receiving server and reachable only from the app server.
- Browser nodes cannot send the token fnn uses to tell watchtower callers apart, so they go through Vowd's gateway, which:
  - takes a per-wallet token in the URL, derived one-way from the wallet's own key, and stores only its hash;
  - accepts a channel only if Vowd's hub has a channel with that id, so nobody can fill it with made-up channels;
  - lets only the wallet that registered a channel or a preimage update or remove it;
  - takes preimages only from a wallet that has a watched channel, and drops them after 15 days (past any hold's expiry);
  - claims each channel or preimage before forwarding it, so two wallets can never both pass the ownership or cap checks;
  - forwards only the seven watchtower methods, one call per message, with size, rate, queue, per-wallet, per-address and global limits;
  - closes only the offending socket on a malformed frame, a flood or a client that stops reading, and is restarted on deploys only when its own code changes, because browser nodes never reconnect a dropped watchtower link.
- A claim against a cheat pays the revoked channel's money to the output the guest's own node prepared; the watchtower's wallet pays only the fee.
- A settlement of a normally closed channel (for example one closed for wallet recovery, or by fnn after a silent connection) is paid by fnn's watchtower to its own wallet.
  The worker traces each such settlement back through Fiber's own cells to the channel's funding outpoint, names the guest from Vowd's recovery record or the hub's record of the closed channel (exactly one channel must match), and forwards the amount to that guest's address, recording the signed transaction before broadcasting it; for that hop Vowd holds the guest's share.
  The watchtower's CKB key is therefore also on the app server (`WATCHTOWER_KEY_FILE`).
- Trust: the watchtower receives the keys needed to settle the guest's channel on chain, as in Fiber's design, and Vowd runs both it and the hub, so it protects guests from a broken or hacked hub, not from Vowd itself.
- Recovery is proven on testnet (`scripts/e2e/recovery-drill.ts`): after the browser's data was cleared, the passkey rebuilt the same wallet and the hub closed the old channel; four hours later the watchtower settled the guest's whole share (499.99998905 CKB, `0x5755b413...`) and the worker forwarded it to the guest's own address (`0xbb43f630...`).
  A second run passed every step in one go, ending with the guest holding a new seat with the returned money and no second gift.
  On the live testnet server, a guest channel closed by fnn was settled the same way and its 499.99998808 CKB forwarded to the guest.
  On mainnet with real CKB the same drill passed every step: the watchtower settled the guest's share (`0x1f033dc5...`), the worker forwarded 149.99998905 CKB (`0xc0f5fe56...`), and the guest held a new seat with it, with no second gift.
- The wallet panel says the watchtower guards a channel only when the watchtower actually holds it.
  fiber-js registers a channel once, when it opens, so a channel opened while the watchtower was off (including every channel opened before 15 December 2026) is watched only while its page is open, and the panel says so.
- Known open issue: fnn v0.10.1's watchtower trusts the funding keys a client registers, and a client who registers keys for its own channel and then spends a cell it built under that funding lock in a particular shape could make the watchtower's periodic check fail for channels checked after it.
  It needs a real channel with Vowd's hub and a crafted on-chain transaction; the fix belongs in fnn (to be reported to its maintainers) and, until then, the gateway's hub-channel check limits who can try.
- The guest's channel keys travel from the gateway to the watchtower node over the cloud provider's private network inside the project, never over the internet unencrypted.
- Nothing here can block a hold, a release or a settlement: the wallet checks the watchtower's health before starting and starts without it when it is down, and a failed report is only logged by the browser node.

## Verified dependencies

- `npm run verify:fiber` and `npm run verify:fiber:mainnet` check the on-chain Fiber scripts (FundingLock, CommitmentLock and their auth library) on live testnet and mainnet against the official deployment record and reproducible-build checksums, and checks that the `fnn` binary is byte-identical to the official v0.10.1 release.
- The receiving-node kit installs `fnn` only after its published SHA-256 digest matches.
- Dependencies are audited with `npm audit`: `ws` is pinned to a patched release through an npm override.
  The remaining advisories sit inside the JoyID wallet signer that `@ckb-ccc/core` bundles: its `zod` 3 copy is referenced only by type definitions, and its `elliptic` copy is never used to sign, because Vowd signs with ccc's own secp256k1 code.

## Privacy

- Guests give a name and an email; the public attendance log shows only ticket ids and payment hashes.
- Names and emails are deleted 90 days after a guest's last event, or on request with `npx tsx scripts/delete-guest.ts <email>`.

## Tests

- 649 automated tests in 81 files, all passing: unit, API, job and feature tests on the Fiber simulator with a controllable clock, including race tests around check-in, settlement, late arrivals, minimum-seat decisions, two-part bonds, approvals, waived bonds, destinations, stablecoin routing, badge minting after a crash, and the mainnet limits.
- Type checking and linting are clean (`npm run typecheck`, `npm run lint` with zero warnings).
- `npm run verify` runs all of the above and then checks every claim in the README against the running system, including a real-browser judge path.
- On Fiber testnet: the full guest and host journey, a guest offline at the door, a server crash before a no-show settle, a hold left until its deadline, online codes and the waitlist, an event cancelled for missing its minimum seats, late arrivals after the doors close, a guest who waits on an open ticket before the door scan, approval and decline, a trusted guest with no bond, a partial forfeit, a kept bond sent to another node, a stablecoin bond, an attendance badge, the mainnet channel sizes, and a staged cheat that Vowd's watchtower caught, paying the whole channel to the guest.
- On Fiber mainnet, with real CKB: two fresh guests through the public site (gift, channel, bond, door release, a badge, a no-show kept), and a guest channel registered with the mainnet watchtower.
- The hold and settlement code has had three independent reviews with proof tests (before the first deployment, before the minimum-seats and late-arrival release, and before the approval, trusted-guest, partial-forfeit, destination, stablecoin, badge and mainnet release); every verified finding is fixed and covered by a regression test.

## Reporting a vulnerability

Please report it privately through the repository's security advisories rather than in a public issue.
