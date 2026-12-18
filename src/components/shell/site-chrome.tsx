"use client";
// The public site's header and footer, and the logo every shell uses. The landing page and the other
// public pages share one design (site-chrome.css): on the landing page it keeps the page's fixed look,
// elsewhere it follows the visitor's theme.
import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { NetworkSwitcher, networkSwitcherShown } from "@/components/network-switcher";
import { cx } from "@/components/ui";
import { SITE_LINKS, SITE_MODE, SITE_NETWORK, isMainnetSite } from "@/lib/client/network";
import { DEMO_VIDEO_URL, REPO_URL, X_URL } from "@/lib/shared/project-facts";
import { ThemeSwitch } from "./theme";
import "./site-chrome.css";

/** The logo for the console: two half-pills passing each other (two sides, one channel); tools/make_readme_art.py draws it. */
export function Logo({ className, size = 26 }: { className?: string; size?: number }) {
  const h = Math.round((size * 22) / 26);
  return (
    <Link href="/" className={cx("inline-flex items-center gap-2 text-[17px] font-semibold tracking-tight text-ink", className)}>
      <Image src="/brand/vowd-mark.svg" alt="" width={size} height={h} unoptimized priority className="dark:hidden" />
      <Image src="/brand/vowd-mark-dark.svg" alt="" width={size} height={h} unoptimized priority className="hidden dark:block" />
      Vowd
    </Link>
  );
}

/**
 * The logo in the public header and footer. `on` names the ground it sits on: "dark" and "light" are
 * fixed (the landing page), "theme" carries both marks and lets the theme pick one.
 */
export function ChromeLogo({ on, size = 28, className }: { on: "dark" | "light" | "theme"; size?: number; className?: string }) {
  const h = Math.round((size * 44) / 52);
  return (
    <Link href="/" className={cx("logo", on === "theme" && "follows-theme", className)} aria-label="Vowd home">
      {on !== "dark" && <Image src="/brand/vowd-mark.svg" alt="" width={size} height={h} unoptimized priority className="mark mark-on-light" />}
      {on !== "light" && <Image src="/brand/vowd-mark-dark.svg" alt="" width={size} height={h} unoptimized priority className="mark mark-on-dark" />}
      <span className="logo-name">Vowd</span>
    </Link>
  );
}

const runsLabel = isMainnetSite ? "On mainnet" : "On testnet";

type Surface = "landing" | "site";

/** In-page anchors on the landing page; full paths everywhere else. */
function navFor(surface: Surface): { href: string; label: string }[] {
  if (surface === "landing") {
    return [
      { href: "#how", label: "How it works" },
      { href: "#guests", label: "Guests" },
      { href: "#log", label: "Attendance log" },
      { href: "#events", label: "Events" },
      { href: "/how-it-runs", label: runsLabel },
    ];
  }
  return [
    { href: "/#how", label: "How it works" },
    { href: "/#events", label: "Events" },
    { href: "/#log", label: "Attendance log" },
    { href: "/me", label: "My RSVPs" },
    { href: "/how-it-runs", label: runsLabel },
  ];
}

/** `surface` "landing" sits in the landing hero; "site" is the band on top of every other public page. */
export function SiteHeader({ surface = "site" }: { surface?: Surface }) {
  const path = usePathname();
  // The menu is open for the page it was opened on, so following a link closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === path;
  const close = () => setOpenOn(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLElement>(null);
  const nav = navFor(surface);

  // Opening moves focus to the first link; Escape closes the menu and returns focus to its button.
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>("a, button")?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpenOn(null);
      toggle.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <header className={cx("l-header", surface === "site" && "site-header")}>
      <ChromeLogo on={surface === "landing" ? "dark" : "theme"} className="l-logo" />
      <nav ref={menu} id="site-menu" className={cx("l-nav", open && "open")} aria-label="Main">
        {nav.map((n) => (
          <Link key={n.href} href={n.href} onClick={close} aria-current={path === n.href ? "page" : undefined}>
            {n.label}
          </Link>
        ))}
        <Link className="l-nav-cta" href="/host" onClick={close}>
          Host console
        </Link>
        {networkSwitcherShown && (
          <div className="l-nav-extra">
            <NetworkSwitcher variant="chrome" />
          </div>
        )}
      </nav>
      <div className="l-header-end">
        <NetworkSwitcher variant="chrome" />
        <Link className="l-btn l-btn-frame l-header-cta" href="/host">
          Host console
        </Link>
        <button
          ref={toggle}
          type="button"
          className="l-menu"
          aria-expanded={open}
          aria-controls="site-menu"
          aria-label={open ? "Close menu" : "Open menu"}
          onClick={() => setOpenOn(open ? null : path)}
        >
          <span />
          <span />
        </button>
      </div>
    </header>
  );
}

type FooterLink = { label: string; href: string; external?: boolean };

const otherSites: FooterLink[] = SITE_LINKS.filter((l) => l.network !== SITE_NETWORK.network).map((l) => ({
  label: l.network === "testnet" ? "Testnet site" : "Mainnet site",
  href: `${l.url}/`,
  external: true,
}));

const COLUMNS: { title: string; links: FooterLink[] }[] = [
  {
    title: "Product",
    links: [
      { label: "Host console", href: "/host" },
      { label: "My RSVPs", href: "/me" },
      { label: "Upcoming events", href: "/#events" },
      { label: "Check this browser", href: "/check" },
    ],
  },
  {
    title: "Verify",
    links: isMainnetSite
      ? [
          { label: "Signed attendance log", href: "/#log" },
          { label: "Who holds what", href: "/#guests" },
          { label: "How it runs on mainnet", href: "/how-it-runs" },
        ]
      : [
          { label: "Signed attendance log", href: "/log/judge-demo" },
          { label: "Judge event", href: "/e/judge-demo" },
          { label: "Who holds what", href: "/#guests" },
          { label: "How it runs on testnet", href: "/how-it-runs" },
        ],
  },
  {
    title: "Network",
    links: [
      ...otherSites,
      { label: "Source on GitHub", href: REPO_URL, external: true },
      { label: "Demo video", href: DEMO_VIDEO_URL, external: true },
      { label: "Vowd on X", href: X_URL, external: true },
      { label: "For AI agents (llms.txt)", href: "/llms.txt" },
      { label: "Fiber Network", href: "https://github.com/nervosnetwork/fiber", external: true },
      { label: "CKB explorer", href: isMainnetSite ? "https://explorer.nervos.org" : "https://testnet.explorer.nervos.org", external: true },
    ],
  },
];

const networkLine = isMainnetSite ? "Fiber Network mainnet" : SITE_MODE === "sim" ? "Simulated Fiber network" : "Fiber Network testnet";

/** The rules sit at the same fractions of the width as the columns; the mountains' sky is transparent, so the rules run down to the ridge. */
export function SiteFooter({ surface = "site", themeSwitch = surface === "site" }: { surface?: Surface; themeSwitch?: boolean }) {
  return (
    <footer className={cx("chrome-foot", surface === "site" && "site-footer")} aria-labelledby="footer-title">
      <h2 id="footer-title" className="chrome-sr-only">
        Vowd
      </h2>
      <div className="chrome-foot-rules" aria-hidden="true">
        <i style={{ left: "4.43%" }} />
        <i style={{ left: "27.19%" }} />
        <i style={{ left: "50%" }} />
        <i style={{ left: "72.76%" }} />
        <i style={{ left: "95.57%" }} />
        <b />
      </div>
      <div className="chrome-foot-cols">
        <div className="chrome-foot-col chrome-foot-brand">
          <ChromeLogo on={surface === "landing" ? "light" : "theme"} size={34} className="chrome-foot-logo" />
          <p>Refundable RSVP bonds for free events: held, not charged</p>
          <p className="chrome-foot-copy">{networkLine}</p>
          {themeSwitch && <ThemeSwitch className="chrome-foot-theme" />}
        </div>
        {COLUMNS.map((c) => (
          <nav key={c.title} className="chrome-foot-col" aria-label={c.title}>
            <h3>{c.title}</h3>
            <ul>
              {c.links.map((l) => (
                <li key={l.label}>
                  {l.external ? (
                    <a href={l.href} target="_blank" rel="noopener noreferrer">
                      {l.label}
                    </a>
                  ) : (
                    <Link href={l.href}>{l.label}</Link>
                  )}
                </li>
              ))}
            </ul>
          </nav>
        ))}
      </div>
      <img
        className="chrome-foot-mountains"
        src="/landing/mountains-1920.webp"
        srcSet="/landing/mountains-960.webp 960w, /landing/mountains-1920.webp 1920w"
        sizes="100vw"
        width={1920}
        height={957}
        alt=""
        loading="lazy"
        decoding="async"
      />
    </footer>
  );
}
