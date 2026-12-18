# On-chain proofs

Every transaction below is real, on CKB mainnet or CKB testnet, and opens on the CKB explorer.
The same list is served to AI agents in [/llms.txt](https://vowd.online/llms.txt) and by the MCP tool `onchain_proofs`.

A Vowd bond itself never touches the chain: it is a Fiber hold invoice inside the guest's own channel, so a check-in (cancel) or a no-show (settle) is an off-chain Fiber payment.
What lands on chain is everything around it: funding a guest's wallet, opening their channel, minting a badge, closing a channel, and the watchtower's claims.
The off-chain part is recorded in each event's signed, hash-chained attendance log, with the payment hash of every hold.

## The demo video, mainnet, 17 December 2026

The guest journey filmed in the [demo video](https://youtu.be/295sLaY3WO0), with real CKB.

| Step | Transaction | Block (UTC) |
|---|---|---|
| Vowd's treasury funds a fresh guest wallet (215 CKB) | [0xef3f0936...a1bdc029](https://explorer.nervos.org/transaction/0xef3f0936e24f9f4c9d46166af54245b2127695a09a5727f872d38555a1bdc029) | 21,281,228 (10:36:28) |
| The guest's private 150 CKB channel to Vowd's hub is funded | [0x1842e4e5...5a31dfbe](https://explorer.nervos.org/transaction/0x1842e4e595a16075ea27e736ca9b1931548a8bebe1044de6791eed215a31dfbe) | 21,281,233 (10:37:57) |
| The checked-in guest's attendance badge (Spore) is minted | [0x6043731a...c432ed4f](https://explorer.nervos.org/transaction/0x6043731a0440d936b71449900ba0c9e19819f4611975c48d5769bc0ec432ed4f) | 21,281,252 (10:42:16) |

Between the channel and the badge, the 10 CKB hold was locked and then released at the door by a QR scan ("Released in 321 ms. Nothing moved. Fee 0."), off chain.
That check-in is in the event's signed attendance log, which verifies in the browser: [mainnet.vowd.online/log/vowd-builders-evening-hasnxs](https://mainnet.vowd.online/log/vowd-builders-evening-hasnxs).

## Wallet recovery, mainnet, 16 December 2026

A guest cleared their browser; the same passkey restored the same wallet, the hub closed the old channel, and Vowd's watchtower paid the money back.

| Step | Transaction | Block time (UTC) |
|---|---|---|
| The watchtower settles the lost channel | [0x1f033dc5...7373d372](https://explorer.nervos.org/transaction/0x1f033dc5c4297c9f210eb8a4fd62d783a94d353970265b1d64f366317373d372) | 01:03:22 |
| 149.99998905 CKB forwarded back to the guest | [0xc0f5fe56...c19d43](https://explorer.nervos.org/transaction/0xc0f5fe562d4acaec1ff8f1d342669c76c0f92863b785b991a5e44dcdddc19d43) | 01:04:34 |

## First mainnet run, 15 December 2026

| Step | Link | Block time (UTC) |
|---|---|---|
| Attendance badge (Spore) minted for a checked-in guest | [badge on the explorer](https://explorer.nervos.org/dob-info/0xf1f9fb9cee054c2145172fb821cc44a5c0f371278e6a51a5360bb75bf7cc0c92/0x21723b1e287d1468cb15ff58ee43bc14a9669cd269b42ac5283ad1cebc253e95) | 05:52:33 |

## Watchtower drill, testnet, 15 December 2026

A real cheat, staged with a debug build of fnn: an old channel state was broadcast while the guest was offline.
Vowd's watchtower caught it and returned the whole channel to the guest.

| Step | Transaction | Block time (UTC) |
|---|---|---|
| The cheat: a revoked channel state broadcast while the guest was offline | [0x104539c9...ae1c765e](https://testnet.explorer.nervos.org/transaction/0x104539c91be44766123a686ee60bb41d254e9f1a536db5a47af17bf9ae1c765e) | 06:18:12 |
| Vowd's watchtower claims the whole channel for the guest | [0x92bc31f9...23ecc4d78](https://testnet.explorer.nervos.org/transaction/0x92bc31f96d6233341e8201729884b4778be2c8baa7e490f07f0e94923ecc4d78) | 06:19:14 |

## Wallet recovery drill, testnet, 15 December 2026

| Step | Transaction | Block time (UTC) |
|---|---|---|
| The watchtower settles the lost channel | [0x5755b413...1f91536fb5](https://testnet.explorer.nervos.org/transaction/0x5755b41352cddaea7ae32d00012fdeaa65e9557f2c967ee536a87e1f91536fb5) | 11:54:50 |
| The money forwarded back to the guest | [0xbb43f630...f38e2aa4e2](https://testnet.explorer.nervos.org/transaction/0xbb43f6306c1a0e94532d398d52b7dc2c953959a34611f228ff1b93f38e2aa4e2) | 17:03:45 |

## The Fiber scripts and nodes Vowd runs on

`npm run verify:fiber` (and `npm run verify:fiber:mainnet`) checks, against the live chain, that the Fiber FundingLock and CommitmentLock scripts match their official deployment records and reproducible-build checksums, and that the fnn binary Vowd runs is byte-identical to the official v0.10.1 release.
