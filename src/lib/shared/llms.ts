// The text behind /llms.txt: a short, link-rich map of Vowd for language models and AI reviewers
// (llmstxt.org format). /llms-full.txt appends the README, the security notes and the host guide.
import type { Network } from "./network";
import {
  DEMO_VIDEO_URL,
  EXPLORERS,
  JUDGE_EVENT_SLUG,
  JUDGE_STEPS,
  MCP_PATH,
  ONCHAIN_PROOFS,
  PROJECT_NAME,
  PUBLIC_API,
  REPO_URL,
  SITE_URLS,
  SUMMARY,
  TAGLINE,
  X_URL,
  proofUrl,
} from "./project-facts";

export function llmsText(network: Network, siteUrl: string): string {
  const other: Network = network === "testnet" ? "mainnet" : "testnet";
  const raw = (path: string) => `https://raw.githubusercontent.com/ArhamKhan117/Vowd/main/${path}`;
  const lines = [
    `# ${PROJECT_NAME}`,
    "",
    `> ${TAGLINE} ${SUMMARY}`,
    "",
    `This is the ${network} site (${siteUrl}). The ${other} site is ${SITE_URLS[other]}.`,
    network === "mainnet"
      ? "Mainnet runs with real CKB and is invite only; reviewers should try the testnet site, which is open to anyone and needs no wallet app or faucet."
      : "Testnet is open to anyone: no wallet app and no faucet; Vowd's treasury sends test CKB to each new browser wallet.",
    "",
    "## Start here",
    "",
    `- [README](${REPO_URL}#readme): what Vowd is, how it uses Fiber, measured results on testnet and mainnet, known limits, architecture`,
    `- [Demo video](${DEMO_VIDEO_URL}): five minutes, the host side on testnet and a real guest run on CKB mainnet`,
    `- [Vowd on X](${X_URL}): news and updates`,
    `- [Source code](${REPO_URL}): Next.js 16 app, worker, SQLite, Fiber nodes (fnn v0.10.1), fiber-js 0.10.1 in the browser; MIT licence`,
    `- [Full text for models](${siteUrl}/llms-full.txt): this file plus the README, security notes and host guide in one document`,
    `- [How Vowd runs on ${network}](${siteUrl}/how-it-runs): what is live and what is a labelled stand-in`,
    "",
    "## Try it end to end (testnet, desktop Chrome)",
    "",
    ...JUDGE_STEPS.map((s, i) => `${i + 1}. ${s}`),
    "",
    "## MCP server",
    "",
    `- Endpoint: ${siteUrl}${MCP_PATH} (MCP over streamable HTTP, JSON responses, no sign-in, read-only)`,
    `- Add it to Claude Code: \`claude mcp add --transport http vowd ${siteUrl}${MCP_PATH}\``,
    "- Tools: vowd_overview, list_open_events, get_event, get_attendance_log, network_status, onchain_proofs, judge_walkthrough",
    "",
    "## Public API (read-only, no sign-in)",
    "",
    ...PUBLIC_API.map((e) => `- \`${e.method} ${siteUrl}${e.path}\`: ${e.what}`),
    "",
    "## On-chain proofs",
    "",
    ...ONCHAIN_PROOFS.map((p) => `- [${p.what}](${proofUrl(p)}) (${p.network}, ${p.at})`),
    `- Explorers: testnet ${EXPLORERS.testnet}, mainnet ${EXPLORERS.mainnet}`,
    "",
    "## Verify the claims yourself",
    "",
    `- \`npm install && npm run local\` runs the whole app on a simulated Fiber network with no funds (http://localhost:41000, judge event at /e/${JUDGE_EVENT_SLUG}).`,
    "- `npm test` runs the automated suite; `npm run verify -- --base <site> --ui` checks every documented claim against a running site, including a real-browser hold and release.",
    "- `npm run verify:fiber` checks the on-chain Fiber scripts and the fnn binary against their published hashes.",
    "",
    "## Docs",
    "",
    `- [README.md](${raw("README.md")})`,
    `- [SECURITY.md](${raw("SECURITY.md")}): trust model, what each party can and cannot do, test coverage`,
    `- [docs/hosts.md](${raw("docs/hosts.md")}): running events as a host, with your own Fiber node`,
    `- [deploy/README.md](${raw("deploy/README.md")}): one server, the receiving server, mainnet and the watchtower`,
    `- [CLAUDE.md](${raw("CLAUDE.md")}): architecture notes, commands and traps for coding agents`,
    "",
  ];
  return lines.join("\n");
}
