# Vowd: guide for AI agents

Vowd gives free events refundable RSVP bonds on the Fiber Network (CKB): a guest locks a small bond as a Fiber hold invoice from a passkey wallet in the browser, check-in cancels the hold (nothing moves, fee 0), and a no-show's hold settles to the host after a grace period.

- Live: https://vowd.online (testnet, open to anyone) and https://mainnet.vowd.online (mainnet, invite only).
- Map for models: https://vowd.online/llms.txt, everything in one file: https://vowd.online/llms-full.txt.
- MCP server (read-only, no sign-in): https://vowd.online/api/mcp, for example `claude mcp add --transport http vowd https://vowd.online/api/mcp`.
- Read next: README.md (what and why, measured results), SECURITY.md (trust model), CLAUDE.md (architecture, commands, traps).

## Run, test, verify

- `npm install && npm run local`: the whole app on a simulated Fiber network, no funds needed, at http://localhost:41000 (judge event at /e/judge-demo).
- `npm test` (vitest), `npm run lint`, `npm run typecheck`.
- `npm run verify -- --base https://vowd.online --skip-tests --ui`: checks every documented claim against the live site, including a real-browser hold and release.
- `npm run verify:fiber`: checks the on-chain Fiber scripts and the fnn binary against their published hashes.

## Where things are

- `src/lib/server/services/holds.ts`: the hold state machine; a payment hash with a recorded check-in is never settled.
- `src/lib/shared/timing.ts`: hold timing (final expiry, TLC limit, deadline guard).
- `src/worker/` and `src/lib/server/jobs/`: poller, settlement, deadline guard, waitlist, watchtower payouts.
- `src/lib/client/hold-flow.ts` and `src/lib/client/wallet/`: the browser wallet and the lock flow.
- `src/app/api/`: thin routes over the services; `src/app/api/mcp/route.ts` is the MCP server.
- `scripts/e2e/`: testnet and mainnet journeys and drills; `scripts/verify.ts`: the claim checker.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
