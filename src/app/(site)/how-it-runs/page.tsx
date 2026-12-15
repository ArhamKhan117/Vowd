import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Bracketed, Chip, Panel } from "@/components/ui";
import { isMainnetSite } from "@/lib/client/network";
import { EmailDeliveryItem } from "./email-item";

export const metadata: Metadata = { title: isMainnetSite ? "How Vowd runs on mainnet" : "How Vowd runs on testnet" };

interface Item {
  title: string;
  body: ReactNode;
}

const live: Item[] = [
  {
    title: "Real Fiber testnet hold invoices",
    body: "Each seat is a hold invoice on the receiving node: new_invoice to create it, cancel_invoice to release it at check-in, settle_invoice only when a bond is kept, such as a no-show's after the end plus grace.",
  },
  {
    title: "A browser Fiber node with a passkey",
    body: "The guest's wallet is a Fiber node running in the browser, unlocked by a passkey. No seed phrase, no wallet app to download.",
  },
  {
    title: "Real channels and payment hashes",
    body: "Each guest opens a private channel to Vowd's hub on testnet, and every status on a ticket, the dashboard and the attendance log carries the payment hash of the hold it refers to. A CKB channel sets aside 100 CKB of the guest's side (a stablecoin channel 181 CKB), shown in the wallet and returned when the channel closes.",
  },
  {
    title: "Door scans, check-in codes and the waitlist",
    body: "A scan or a code releases the hold within about a second; a free release before the cutoff hands the seat to the next person on the waitlist.",
  },
  {
    title: "Event rules on real holds",
    body: "Approving each guest, partial forfeits for late arrivals and sending kept bonds to another node act on real hold invoices: a decline is a cancel_invoice, a late share is its own settled invoice. Trusted guests skip the hold altogether.",
  },
  {
    title: "Signed attendance log",
    body: "Every outcome is signed with Vowd's Ed25519 log key and chained to the one before, so anyone can check it.",
  },
  {
    title: "Two ways to receive",
    body: "On the host's own node, so Vowd never holds a guest's bond or a host's forfeit; or in fallback mode, where a kept bond passes through Vowd's hub on its way to the host. Fallback mode is marked wherever it is used.",
  },
];

const standIns: Item[] = [
  {
    title: "Bonds are test CKB from Vowd's treasury",
    body: "Guests try Vowd without buying anything: the treasury sends each new wallet the test CKB it holds. Because the money is sponsored, Vowd reports who turned up, not how much a bond changes it.",
  },
  {
    title: "USD figures are labels",
    body: "Any dollar amount next to a bond is a label over test CKB, not a price.",
  },
  {
    title: "Stable-value bonds use vUSD, Vowd's test dollar",
    body: "Where a host asks for a bond in dollars, guests hold vUSD: a token Vowd issues on testnet only, standing in for Stable++ RUSD, whose testnet faucet was failing its own claims on chain in December 2026. It travels through its own Fiber channels exactly as RUSD would, and the treasury sends it with the test CKB.",
  },
  {
    title: "Attendance badges are minted on CKB testnet",
    body: "A badge is a real Spore in the guest's own testnet wallet, inside one collection per event, paid for with test CKB from Vowd's treasury.",
  },
  {
    title: "Demo host accounts receive on a node Vowd operates",
    body: "So anyone can try hosting in a minute. Hosts connect their own node for their events, with the same code path.",
  },
  {
    title: "Simulator mode for local runs",
    body: (
      <>
        A local run started with <code className="font-mono text-[14px]">npm run local</code> replaces the Fiber nodes with an in-memory simulator and shows{" "}
        <Chip tone="sim">SIMULATED FIBER (no real nodes)</Chip> on every page. The hosted site always runs on testnet.
      </>
    ),
  },
];

// The mainnet site is a small, capped demo with real CKB.
const mainnetLive: Item[] = [
  {
    title: "Real Fiber mainnet hold invoices",
    body: "Each seat is a hold invoice on a mainnet receiving node: created when the guest holds a seat, cancelled at check-in, settled only when a bond is kept, such as a no-show's after the end plus grace.",
  },
  {
    title: "A browser Fiber node with a passkey",
    body: "The guest's wallet is a Fiber node running in the browser on CKB mainnet, unlocked by a passkey. Its keys never leave the browser.",
  },
  {
    title: "Tested end to end with real CKB",
    body: "Fresh guests through this site have been gifted CKB, opened channels, held bonds, been released at the door, collected a badge, had a no-show's bond kept and restored a wallet after a cleared browser, all on mainnet.",
  },
  {
    title: "Real channels, real CKB",
    body: "Each guest opens a private channel to Vowd's mainnet hub, and every status carries the payment hash of the hold it refers to. The channel sets aside 100 CKB of the guest's side, shown in the wallet and returned when the channel closes.",
  },
  {
    title: "Attendance badges on mainnet",
    body: "A checked-in guest can collect a real Spore badge into their own mainnet wallet. Vowd's treasury pays for the CKB it stores, up to five badges per event.",
  },
  {
    title: "The same rules as testnet",
    body: "Door scans, check-in codes, the waitlist, the deadline guard and the signed attendance log run exactly as they do on testnet.",
  },
];

const mainnetLimits: Item[] = [
  {
    title: "Invite-only events",
    body: "Every mainnet event needs its invite link to reserve, and only hosts Vowd has invited can create events.",
  },
  {
    title: "Sponsored bonds from Vowd's treasury",
    body: "Vowd sends each new guest wallet the CKB it holds, from a fixed demo budget, so guests try Vowd on mainnet without buying anything.",
  },
  {
    title: "Small bonds, few seats",
    body: "Bonds and seats are capped, and so is the number of holds live at once across every event.",
  },
  {
    title: "Kept bonds go to the host's receiving node",
    body: "On Vowd's own demo events that node is operated by Vowd. Hosts who run real events connect their own node.",
  },
  {
    title: "A pause switch",
    body: "Vowd can stop new reservations at once. Holds already taken always resolve as normal.",
  },
];

const reliability: Item[] = [
  {
    title: "A watchtower guards each channel",
    body: "The guest's wallet reports every channel state to Vowd's watchtower, on a server apart from the hub. If anyone publishes an old channel state while the page is closed, the watchtower claims the whole channel for the guest. Vowd runs both the hub and the watchtower, so it protects guests from a broken or hacked hub, not from Vowd itself.",
  },
  {
    title: "Every hold resolves before its deadline",
    body: "A deadline guard returns any hold still open 30 minutes before Fiber's own fail-back point, so nothing is ever left to expire on its own.",
  },
  {
    title: "Restart-safe by design",
    body: "On every start the worker rebuilds each hold from node state before it does anything else. Vowd never restarts a Fiber node while a hold is live, and new holds wait while a node reconnects.",
  },
  {
    title: "Capacity with a safety margin",
    body: "Fiber allows 125 pending payments per channel direction; Vowd keeps up to 100 live holds per receiving node by default and routes each hold over the channel with the most free balance.",
  },
  {
    title: "The wallet lives in the guest's browser",
    body: "Closing the tab is fine: the passkey unlocks the same wallet next time, the watchtower guards the channel meanwhile, and every hold resolves on time. If this browser's data is cleared, the passkey restores the same wallet, and the money in its old channel comes back to it a few hours later.",
  },
  {
    title: "Verified Fiber code",
    body: "The on-chain Fiber scripts and the node software Vowd runs are checked against their official sources and deployment records.",
  },
];

function List({ items, tone }: { items: Item[]; tone: "released" | "held" | "neutral" }) {
  const mark = { released: "text-released", held: "text-held", neutral: "text-ink-3" }[tone];
  return (
    <ul className="flex flex-col divide-y divide-line">
      {items.map((i, n) => (
        <li key={i.title} className="flex gap-3 py-3.5 first:pt-0 last:pb-0">
          <span aria-hidden="true" className={`tabular mt-[3px] w-6 shrink-0 font-mono text-[12px] ${mark}`}>
            {String(n + 1).padStart(2, "0")}
          </span>
          <div className="min-w-0">
            <h3 className="text-[15px] font-semibold text-ink">{i.title}</h3>
            <p className="mt-0.5 text-[15px] leading-relaxed text-ink-2">{i.body}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

function Section({ id, title, chip, children }: { id: string; title: string; chip: ReactNode; children: ReactNode }) {
  return (
    <Panel id={id} title={title} aside={chip} bodyClassName="p-5 sm:p-6">
      {children}
    </Panel>
  );
}

function Intro({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <Bracketed className="text-accent">{isMainnetSite ? "Mainnet" : "Testnet"}</Bracketed>
      <h1 className="mt-2 text-[30px] font-semibold leading-tight tracking-tight text-ink sm:text-[38px]">{title}</h1>
      <p className="mt-3 text-[16px] leading-relaxed text-ink-2">{children}</p>
    </div>
  );
}

export default function HowItRunsPage() {
  if (isMainnetSite) {
    return (
      <div className="mx-auto flex max-w-3xl flex-col gap-6">
        <Intro title="How Vowd runs on mainnet">
          This is Vowd on the Fiber Network mainnet with real CKB, tested end to end and open to invited hosts while it grows. Here is what is live, the limits it runs with, and how Vowd keeps every hold safe.
        </Intro>
        <Section id="live" title="Live on Fiber mainnet" chip={<Chip tone="released">Real, on mainnet</Chip>}>
          <List items={mainnetLive} tone="released" />
        </Section>
        <Section id="limits" title="Demo limits" chip={<Chip tone="held">Capped on purpose</Chip>}>
          <List items={mainnetLimits} tone="held" />
          <EmailDeliveryItem number={mainnetLimits.length + 1} />
        </Section>
        <Section id="reliability" title="Built for reliability" chip={<Chip tone="neutral">How holds stay safe</Chip>}>
          <List items={reliability} tone="neutral" />
        </Section>
      </div>
    );
  }
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <Intro title="How Vowd runs on testnet">
        Vowd runs on the Fiber Network testnet with test CKB. Here is what is live, which parts are testnet stand-ins, and how Vowd keeps every hold safe. Stand-ins are also labelled where they appear.
      </Intro>
      <Section id="live" title="Live on Fiber testnet" chip={<Chip tone="released">Real, on testnet</Chip>}>
        <List items={live} tone="released" />
      </Section>
      <Section id="stand-ins" title="Testnet stand-ins" chip={<Chip tone="held">Labelled in the app</Chip>}>
        <List items={standIns} tone="held" />
        <EmailDeliveryItem number={standIns.length + 1} />
      </Section>
      <Section id="reliability" title="Built for reliability" chip={<Chip tone="neutral">How holds stay safe</Chip>}>
        <List items={reliability} tone="neutral" />
      </Section>
    </div>
  );
}
