// Header switch between Vowd's testnet and mainnet sites. Each network is its own site (its own
// wallet storage, passkey scope and database), so switching opens the other site's home page.
// "chrome" is the public header's look (components/shell/site-chrome.css); the default is the console's.
import { SITE_LINKS, SITE_NETWORK } from "@/lib/client/network";

/** True when this build knows both sites, so the switch renders. */
export const networkSwitcherShown = SITE_LINKS.length >= 2 && SITE_LINKS.some((l) => l.network === SITE_NETWORK.network);

const ORDER: ("testnet" | "mainnet")[] = ["testnet", "mainnet"];

export function NetworkSwitcher({ variant = "console" }: { variant?: "console" | "chrome" }) {
  const here = SITE_NETWORK.network;
  if (!networkSwitcherShown) return null;
  if (variant === "chrome") {
    return (
      <div role="group" aria-label="Network" className="net-switch">
        {ORDER.map((net) => {
          const link = SITE_LINKS.find((l) => l.network === net);
          const label = net === "testnet" ? "Testnet" : "Mainnet";
          if (!link) return null;
          return net === here ? (
            <span key={net} aria-current="true">
              {label}
            </span>
          ) : (
            <a key={net} href={`${link.url}/`}>
              {label}
            </a>
          );
        })}
      </div>
    );
  }
  return (
    <div role="group" aria-label="Network" className="flex items-center rounded-[3px] border border-line-strong bg-sunken p-0.5 font-mono text-[11.5px] font-medium uppercase tracking-[0.06em]">
      {ORDER.map((net) => {
        const link = SITE_LINKS.find((l) => l.network === net);
        const label = net === "testnet" ? "Testnet" : "Mainnet";
        if (!link) return null;
        if (net === here) {
          return (
            <span key={net} aria-current="true" className={`rounded-[2px] px-2.5 py-1 ${net === "mainnet" ? "bg-accent text-on-accent" : "bg-surface text-ink shadow-[var(--shadow-card)]"}`}>
              {label}
            </span>
          );
        }
        return (
          <a key={net} href={`${link.url}/`} className="rounded-[2px] px-2.5 py-1 text-ink-2 hover:text-ink">
            {label}
          </a>
        );
      })}
    </div>
  );
}
