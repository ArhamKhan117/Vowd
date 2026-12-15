"use client";
// The host console frame: a grouped sidebar (a drawer under 960 px) with the seats card and the
// theme switch at its foot, a sticky top bar with where you are, the page title, "New event" and
// the account menu, then the page and a one-line footer. Pages can name themselves in the top bar
// with useConsoleTitle (the event dashboard shows the event's title).
import "./console.css";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { NetworkSwitcher } from "@/components/network-switcher";
import { hostApi, type HostEventListItem } from "@/components/host/api";
import { demoSample, showDemoData } from "@/components/host/demo-data";
import { isDemoHostEmail } from "@/components/host/demo-login";
import { Icon, type IconName } from "@/components/host/icon";
import { useResource } from "@/components/host/use-resource";
import type { HostDto } from "@/lib/shared/api";
import { useNow } from "@/components/ui";
import { isMainnetSite } from "@/lib/client/network";
import { Logo } from "./site-chrome";
import { ThemeSwitch } from "./theme";

const SIMULATED = process.env.NEXT_PUBLIC_VOWD_FIBER_MODE === "sim";

// ---------- page title from the page ----------

const TitleContext = createContext<(t: { path: string; title: string } | null) => void>(() => undefined);

/** Shows `title` in the top bar while the calling page is open (null keeps the route's name). */
export function useConsoleTitle(title: string | null) {
  const set = useContext(TitleContext);
  const path = usePathname();
  useEffect(() => {
    if (!title) return;
    set({ path, title });
    return () => set(null);
  }, [set, path, title]);
}

// ---------- navigation ----------

interface NavItem {
  href: string;
  label: string;
  icon: IconName;
  active: (path: string) => boolean;
  count?: number;
}

const isEventPage = (p: string) => /^\/host\/events\/[^/]+/.test(p) && p !== "/host/events/new";

function navGroups(eventCount: number | undefined): { label: string; items: NavItem[] }[] {
  return [
    {
      label: "Workspace",
      items: [
        { href: "/host", label: "Overview", icon: "home", active: (p) => p === "/host" },
        { href: "/host/events", label: "Events", icon: "list", active: (p) => p === "/host/events" || isEventPage(p), count: eventCount },
      ],
    },
    {
      label: "Host",
      items: [
        { href: "/host/events/new", label: "Create an event", icon: "plus", active: (p) => p === "/host/events/new" },
        { href: "/host/door", label: "Door check", icon: "door", active: (p) => p.startsWith("/host/door") },
        { href: "/host/log", label: "Attendance log", icon: "log", active: (p) => p.startsWith("/host/log") },
      ],
    },
    {
      label: "System",
      items: [{ href: "/host/settings", label: "Settings", icon: "settings", active: (p) => p.startsWith("/host/settings") || p.startsWith("/host/node") }],
    },
  ];
}

/** The top bar's trail and title for a console path. */
function routeMeta(path: string): { crumbs: { label: string; href?: string }[]; title: string } {
  const network = isMainnetSite ? "Mainnet" : "Testnet";
  const base = [{ label: "Console" }, { label: network }];
  const events = [{ label: "Console" }, { label: "Events", href: "/host/events" }];
  if (path === "/host") return { crumbs: base, title: "Overview" };
  if (path === "/host/events") return { crumbs: base, title: "Events" };
  if (path === "/host/events/new") return { crumbs: events, title: "Create an event" };
  const m = /^\/host\/events\/([^/]+)(?:\/(edit|code))?$/.exec(path);
  if (m) {
    if (m[2] === "edit") return { crumbs: events, title: "Edit event" };
    if (m[2] === "code") return { crumbs: events, title: "Online check-in code" };
    return { crumbs: events, title: "Event" };
  }
  if (path.startsWith("/host/door")) return { crumbs: base, title: "Door check" };
  if (path.startsWith("/host/log")) return { crumbs: base, title: "Attendance log" };
  if (path.startsWith("/host/settings") || path.startsWith("/host/node")) return { crumbs: base, title: "Settings" };
  return { crumbs: base, title: "Console" };
}

// The drawer is only a dialog under this width; above it the sidebar is part of the page.
const NARROW = "(max-width: 960px)";
function subscribeNarrow(cb: () => void) {
  const mq = matchMedia(NARROW);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
}
function useNarrow(): boolean {
  return useSyncExternalStore(
    subscribeNarrow,
    () => matchMedia(NARROW).matches,
    () => false,
  );
}

// ---------- the shell ----------

export function HostShell({ host, children }: { host: HostDto; children: ReactNode }) {
  const path = usePathname();
  // The menu belongs to the page it was opened on, so following a link closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === path;
  const narrow = useNarrow();
  const menuButton = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLElement>(null);
  const [named, setNamed] = useState<{ path: string; title: string } | null>(null);
  const setTitle = useCallback((t: { path: string; title: string } | null) => setNamed(t), []);
  // Refetched on every page change, so the counts follow publishes and new events.
  const events = useResource(`shell-events:${path}`, (signal) => hostApi.listEvents(signal));
  const list = events.data;
  const meta = routeMeta(path);
  const title = named && named.path === path ? named.title : meta.title;
  const crumbs = SIMULATED ? [...meta.crumbs, { label: "Simulated" }] : meta.crumbs;

  useEffect(() => {
    document.querySelector(".vc .main")?.scrollTo?.(0, 0);
  }, [path]);

  // While the phone drawer is open: Escape closes it, focus moves into it and Tab stays inside it
  // (it is a modal dialog), and the page behind stays put.
  useEffect(() => {
    if (!open) return;
    const button = menuButton.current;
    drawer.current?.querySelector<HTMLElement>("a[href],button")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return setOpenOn(null);
      if (e.key !== "Tab" || !drawer.current) return;
      const items = [...drawer.current.querySelectorAll<HTMLElement>("a[href],button,input,select,textarea,[tabindex]")].filter(
        (el) => !el.hasAttribute("disabled") && el.tabIndex >= 0 && el.getClientRects().length > 0,
      );
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      const inside = active instanceof Node && drawer.current.contains(active);
      if (e.shiftKey && (active === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      button?.focus();
    };
  }, [open]);

  const drawerOpen = narrow && open;
  const close = () => setOpenOn(null);

  return (
    <TitleContext.Provider value={setTitle}>
      <div className="vc">
        <div className="app-bg">
          <a className="skip-link" href="#page">
            Skip to content
          </a>
          <div className="app">
            {drawerOpen && <div className="side-scrim" onClick={close} aria-hidden="true" />}
            <aside
              ref={drawer}
              id="host-menu"
              className={`side${drawerOpen ? " open" : ""}`}
              aria-label="Host console"
              role={drawerOpen ? "dialog" : undefined}
              aria-modal={drawerOpen ? true : undefined}
              inert={narrow && !open ? true : undefined}
            >
              <div className="side-top">
                <Logo size={26} />
                <button type="button" className="icon-square top-menu" aria-label="Close menu" onClick={close}>
                  <Icon name="x" />
                </button>
              </div>
              {navGroups(list && list.length > 0 ? list.length : undefined).map((g) => (
                <div key={g.label}>
                  <p className="side-label">{g.label}</p>
                  <nav className="side-nav" aria-label={g.label}>
                    {g.items.map((i) => {
                      const on = i.active(path);
                      return (
                        <Link key={i.href} href={i.href} onClick={close} className={on ? "active" : undefined} aria-current={on ? "page" : undefined}>
                          <Icon name={i.icon} />
                          {i.label}
                          {i.count !== undefined && <span className="side-count">{i.count}</span>}
                        </Link>
                      );
                    })}
                  </nav>
                </div>
              ))}
              <SideFoot events={list} />
            </aside>
            <div className="main">
              <header className="top">
                <button
                  ref={menuButton}
                  type="button"
                  className="icon-square top-menu"
                  aria-label="Open menu"
                  aria-expanded={drawerOpen}
                  aria-controls="host-menu"
                  onClick={() => setOpenOn(open ? null : path)}
                >
                  <Icon name="menu" />
                </button>
                <div className="top-title">
                  <nav aria-label="Breadcrumb">
                    <ol className="crumbs">
                      {crumbs.map((c, i) => (
                        <li key={`${c.label}-${i}`}>
                          {i > 0 && <span aria-hidden="true">/ </span>}
                          {c.href ? <Link href={c.href}>{c.label}</Link> : <span>{c.label}</span>}
                        </li>
                      ))}
                    </ol>
                  </nav>
                  <h1 title={title}>{title}</h1>
                </div>
                <div className="top-actions">
                  <span className="hide-sm">
                    <NetworkSwitcher />
                  </span>
                  {path !== "/host/events/new" && (
                    <Link href="/host/events/new" className="btn btn-primary hide-sm">
                      <Icon name="plus" /> New event
                    </Link>
                  )}
                  <AccountButton host={host} />
                </div>
              </header>
              <main className="content" id="page" tabIndex={-1}>
                {children}
              </main>
              <footer className="content-foot">
                <span>{isMainnetSite ? "Mainnet demo: real CKB, invite-only events, sponsored bonds." : "Testnet only: bonds are test CKB with no value."}</span>
                {SIMULATED && <span>Simulated Fiber: no real nodes.</span>}
                <span className="spacer" />
                <Link href="/how-it-runs">{isMainnetSite ? "How Vowd runs on mainnet" : "How Vowd runs on testnet"}</Link>
                <Link href="/">Home</Link>
              </footer>
            </div>
          </div>
        </div>
      </div>
    </TitleContext.Provider>
  );
}

// ---------- sidebar foot: seats taken and the theme ----------

function SideFoot({ events }: { events: HostEventListItem[] | undefined }) {
  // The host's upcoming published events; a host with none on testnet sees the sample's figures.
  const now = useNow(60_000);
  const sample = events && showDemoData(events);
  const source = sample ? demoSample(now).events : (events ?? []);
  const upcoming = source.filter((e) => e.status === "published" && e.endsAt >= now);
  const seats = upcoming.reduce((a, e) => a + e.capacity, 0);
  const taken = upcoming.reduce((a, e) => a + e.seatsHeld, 0);
  const share = seats ? taken / seats : 0;
  return (
    <div className="side-foot">
      <div className="side-card">
        <div className="side-card-head">
          <span>Seats taken</span>
          <span>{seats ? `${Math.round(share * 100)}%` : "-"}</span>
        </div>
        <div className="side-card-value">
          {events ? taken : "-"} <small>/ {events ? seats : "-"}</small>
        </div>
        <div className="dots-bar" aria-hidden="true">
          <span style={{ width: `${share * 100}%` }} />
        </div>
        <p>{sample ? "Sample figures until your first event" : "Across your upcoming events"}</p>
      </div>
      <ThemeSwitch className="theme-switch" />
    </div>
  );
}

// ---------- account menu ----------

function AccountButton({ host }: { host: HostDto }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const demo = isDemoHostEmail(host.email);
  const name = host.name || host.email;
  const receiving = !host.mode ? "Receiving not set up" : host.mode === "fallback" ? "Fallback receiving" : host.hubChannelReady ? "Receiving ready" : "Receiving channel opening";
  const tone = !host.mode ? "bad" : host.mode === "fallback" || host.hubChannelReady ? "ok" : "warn";

  // Open: focus moves into the menu. Escape closes it and returns focus to the button; a click
  // outside or focus leaving the menu closes it.
  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>("a[href],button")?.focus();
    const onDown = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const signOut = () => {
    setSigningOut(true);
    hostApi
      .logout(host.csrfToken)
      .catch(() => undefined)
      .finally(() => router.replace("/host/login"));
  };

  return (
    <div
      ref={wrap}
      className="account"
      onBlur={(e) => {
        if (open && e.relatedTarget instanceof Node && !wrap.current?.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <button ref={button} type="button" className="account-chip" aria-expanded={open} aria-controls="account-menu" onClick={() => setOpen((o) => !o)}>
        <span className="dot" aria-hidden="true" />
        <span className="account-name">{name}</span>
        {demo && <span className="account-tag">Demo</span>}
        <span className="sr-only">, account menu</span>
      </button>
      {open && (
        <div ref={panel} id="account-menu" className="popover" role="dialog" aria-label="Account">
          <span className="popover-head">Signed in as</span>
          <div className="account-who">
            {host.name && <b>{host.name}</b>}
            <span className="mono small">{host.email}</span>
            {demo && <span className="pill tone-neutral">Demo account</span>}
          </div>
          <span className={`status-dot ${tone}`}>
            <i />
            {receiving}
          </span>
          <div className="row">
            <Link className="btn btn-secondary btn-sm" href="/" onClick={() => setOpen(false)}>
              <Icon name="external" /> View public site
            </Link>
            <Link className="btn btn-ghost btn-sm" href="/host/settings" onClick={() => setOpen(false)}>
              <Icon name="settings" /> Settings
            </Link>
          </div>
          <button type="button" className="btn btn-secondary btn-sm account-signout" onClick={signOut} disabled={signingOut}>
            <Icon name={signingOut ? "spinner" : "logout"} /> {signingOut ? "Signing out..." : "Sign out"}
          </button>
        </div>
      )}
    </div>
  );
}
