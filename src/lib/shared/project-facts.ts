// Facts about Vowd for machine readers: llms.txt, llms-full.txt and the MCP server read them, so the
// three always agree. Every on-chain proof here is a real transaction or Spore id on the CKB
// explorer; the times are the block times.
import type { Network } from "./network";

export const PROJECT_NAME = "Vowd";
export const TAGLINE = "Held, not charged.";
export const SUMMARY =
  "Vowd gives free events refundable RSVP bonds on the Fiber Network (CKB). A guest reserves a seat by locking a small bond as a Fiber hold invoice from a wallet that runs inside their browser and unlocks with a passkey. At the door the host scans the guest in and the hold is cancelled at once: nothing moves and there is no fee. A no-show's hold goes to the host after a grace period, and a seat released in time goes to the waitlist.";

export const REPO_URL = "https://github.com/ArhamKhan117/Vowd";
export const DEMO_VIDEO_URL = "https://youtu.be/295sLaY3WO0";
export const X_URL = "https://x.com/UseVowd";
export const SITE_URLS: Record<Network, string> = {
  testnet: "https://vowd.online",
  mainnet: "https://mainnet.vowd.online",
};
export const MCP_PATH = "/api/mcp";
export const JUDGE_EVENT_SLUG = "judge-demo";

export interface OnchainProof {
  what: string;
  network: Network;
  /** Explorer path after the network's explorer origin. */
  path: string;
  /** Block time, UTC. */
  at: string;
}

const tx = (hash: string) => `/transaction/${hash}`;

export const ONCHAIN_PROOFS: OnchainProof[] = [
  { what: "Watchtower drill: a revoked channel state broadcast while the guest was offline (the cheat)", network: "testnet", path: tx("0x104539c91be44766123a686ee60bb41d254e9f1a536db5a47af17bf9ae1c765e"), at: "2026-12-15T06:18:12.116Z" },
  { what: "Watchtower drill: Vowd's watchtower claims the whole channel for the guest", network: "testnet", path: tx("0x92bc31f96d6233341e8201729884b4778be2c8baa7e490f07f0e94923ecc4d78"), at: "2026-12-15T06:19:14.378Z" },
  { what: "Wallet recovery drill on testnet: the watchtower settles the lost channel", network: "testnet", path: tx("0x5755b41352cddaea7ae32d00012fdeaa65e9557f2c967ee536a87e1f91536fb5"), at: "2026-12-15T11:54:50.378Z" },
  { what: "Wallet recovery drill on testnet: the money forwarded back to the guest", network: "testnet", path: tx("0xbb43f6306c1a0e94532d398d52b7dc2c953959a34611f228ff1b93f38e2aa4e2"), at: "2026-12-15T17:03:45.764Z" },
  { what: "Mainnet attendance badge (Spore) minted for a checked-in guest", network: "mainnet", path: "/dob-info/0xf1f9fb9cee054c2145172fb821cc44a5c0f371278e6a51a5360bb75bf7cc0c92/0x21723b1e287d1468cb15ff58ee43bc14a9669cd269b42ac5283ad1cebc253e95", at: "2026-12-15T05:52:33.744Z" },
  { what: "Mainnet wallet recovery: the watchtower settles the lost channel", network: "mainnet", path: tx("0x1f033dc5c4297c9f210eb8a4fd62d783a94d353970265b1d64f366317373d372"), at: "2026-12-16T01:03:22.586Z" },
  { what: "Mainnet wallet recovery: 149.99998905 CKB forwarded back to the guest", network: "mainnet", path: tx("0xc0f5fe562d4acaec1ff8f1d342669c76c0f92863b785b991a5e44dcdddc19d43"), at: "2026-12-16T01:04:34.221Z" },
  { what: "Demo video, mainnet: Vowd's treasury funds a fresh guest wallet (215 CKB)", network: "mainnet", path: tx("0xef3f0936e24f9f4c9d46166af54245b2127695a09a5727f872d38555a1bdc029"), at: "2026-12-17T10:36:28.037Z" },
  { what: "Demo video, mainnet: the guest's private 150 CKB channel to Vowd's hub is funded", network: "mainnet", path: tx("0x1842e4e595a16075ea27e736ca9b1931548a8bebe1044de6791eed215a31dfbe"), at: "2026-12-17T10:37:57.174Z" },
  { what: "Demo video, mainnet: the checked-in guest's attendance badge (Spore) is minted", network: "mainnet", path: tx("0x6043731a0440d936b71449900ba0c9e19819f4611975c48d5769bc0ec432ed4f"), at: "2026-12-17T10:42:16.574Z" },
];

export const EXPLORERS: Record<Network, string> = {
  testnet: "https://testnet.explorer.nervos.org",
  mainnet: "https://explorer.nervos.org",
};

export function proofUrl(p: OnchainProof): string {
  return `${EXPLORERS[p.network]}${p.path}`;
}

/** The end-to-end path a reviewer can follow on the testnet site, in a desktop Chrome. */
export const JUDGE_STEPS = [
  `Open ${SITE_URLS.testnet}/e/${JUDGE_EVENT_SLUG} (the judge event, always open).`,
  'Tick "Yes, I will", enter any name and email, and press "Reserve with a 100 CKB hold". One passkey prompt creates a wallet in the page; Vowd sends it test CKB and opens a Fiber channel (two to three and a half minutes the first time).',
  'The page locks the hold and shows "Your seat is held" with the payment hash. No money has moved.',
  `Open ${SITE_URLS.testnet}/door/self/${JUDGE_EVENT_SLUG} in another tab and copy the venue code.`,
  'Enter the code on the ticket and press "Check in". The ticket shows "Released in N ms. Nothing moved. Fee 0." with the channel balance before and after.',
  `Check the signed attendance log at ${SITE_URLS.testnet}/log/${JUDGE_EVENT_SLUG} and press "Verify in this browser".`,
  `As a host: ${SITE_URLS.testnet}/host/login, "Try as a demo host (no email)"; an empty testnet console shows labelled sample data until you create an event.`,
];

export interface ApiEndpoint {
  method: "GET" | "POST";
  path: string;
  what: string;
}

/** Public, unauthenticated, read-only endpoints (same paths on both sites). */
export const PUBLIC_API: ApiEndpoint[] = [
  { method: "GET", path: "/api/health", what: "Liveness of the web app, database, Fiber hub and worker; the network mode." },
  { method: "GET", path: "/api/public/feed", what: "Totals across Vowd and the next open events (always empty on mainnet, which is invite only)." },
  { method: "GET", path: "/api/events/{slug}", what: "An event's public terms: time, place, seats, bond, release cutoff, grace, hold window." },
  { method: "GET", path: "/api/log/{slug}", what: "The event's signed, hash-chained attendance log and whether it verifies (Ed25519 + SHA-256 chain)." },
  { method: "GET", path: "/api/events/{slug}/ics", what: "Calendar file for an event." },
  { method: "GET", path: "/api/hub-info", what: "Vowd's Fiber hub: node id and the multiaddr a browser node connects to." },
  { method: "GET", path: "/api/public-config", what: "What this deployment does: network, email delivery, stablecoin, invite only." },
  { method: "POST", path: MCP_PATH, what: "The MCP server (JSON-RPC over streamable HTTP, read-only tools)." },
];

export function siteFor(network: Network): string {
  return SITE_URLS[network];
}
