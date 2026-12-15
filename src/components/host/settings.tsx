"use client";
// /host/settings: the account (name shown on event pages, email, sign out), how holds are
// received (node-setup.tsx) and where kept bonds can go (destinations.tsx). Each is a hairline
// panel with a mono title; the top bar carries the page title, so the page opens on its lead.
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import { Button, Field, MockLabel } from "@/components/ui";
import { ApiClientError, hostApi } from "./api";
import { isDemoHostEmail } from "./demo-login";
import { DestinationsPanel } from "./destinations";
import { Icon, type IconName } from "./icon";
import { ReceivingSetup } from "./node-setup";
import { useHostSession } from "./session";

const SECTIONS: { id: string; label: string; icon: IconName }[] = [
  { id: "account", label: "Account", icon: "user" },
  { id: "receiving", label: "Receiving node", icon: "pulse" },
  { id: "destinations", label: "Destinations", icon: "send" },
];

export function HostSettings() {
  return (
    <div className="wrap">
      <div className="page-head">
        <span className="eyebrow">Account and receiving</span>
        <p className="lead max-w-[760px]">Your account, the node that receives guests&apos; holds, and where kept bonds can go.</p>
        <nav aria-label="Settings sections" className="row mt-2">
          {SECTIONS.map((s) => (
            <a key={s.id} href={`#${s.id}`} className="btn btn-secondary btn-sm">
              <Icon name={s.icon} /> {s.label}
            </a>
          ))}
        </nav>
      </div>

      <div className="flex flex-col gap-4">
        <AccountSection />

        <SettingsPanel
          id="receiving"
          title="Receiving node"
          description="A hold is a Fiber hold invoice on the receiving node. Check-in cancels it, so nothing moves. A no-show's hold is settled only after the event ends plus your grace period."
        >
          <ReceivingSetup />
        </SettingsPanel>

        <div id="destinations" className="scroll-mt-24">
          <DestinationsPanel />
        </div>
      </div>
    </div>
  );
}

/** A settings section: mono title and a short lead in the head, the content below. */
export function SettingsPanel({ id, title, description, actions, children }: { id?: string; title: string; description?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} className="ov-panel scroll-mt-24">
      <div className="panel-head">
        <div className="grid min-w-0 gap-1">
          <h2 className="panel-title">{title}</h2>
          {description && <p className="panel-sub max-w-3xl leading-relaxed">{description}</p>}
        </div>
        {actions}
      </div>
      <div className="panel-body">{children}</div>
    </section>
  );
}

function AccountSection() {
  const router = useRouter();
  const { host, csrf, refresh } = useHostSession();
  const demo = isDemoHostEmail(host.email);
  const [name, setName] = useState(host.name);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  const save = (e: FormEvent) => {
    e.preventDefault();
    const value = name.trim();
    if (!value) return setMessage({ tone: "error", text: "Enter the name guests should see." });
    if (value.length > 80) return setMessage({ tone: "error", text: "Keep the name under 80 characters." });
    setBusy(true);
    setMessage(null);
    hostApi.updateName(value, csrf).then(
      () => {
        setBusy(false);
        setMessage({ tone: "ok", text: "Saved. Event pages show this name." });
        refresh();
      },
      (err: unknown) => {
        setBusy(false);
        setMessage({ tone: "error", text: err instanceof ApiClientError ? err.message : "Could not save the name. Please try again." });
      },
    );
  };

  const signOut = () => {
    setSigningOut(true);
    hostApi
      .logout(csrf)
      .catch(() => undefined)
      .finally(() => router.replace("/host/login"));
  };

  return (
    <SettingsPanel id="account" title="Account" description="Guests see your name on event pages. Your email is never shown to them.">
      <div className="grid gap-6 lg:grid-cols-2">
        <form onSubmit={save} noValidate className="flex flex-col gap-3">
          <Field
            id="host-name"
            label="Name shown to guests"
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
            error={message?.tone === "error" ? message.text : null}
            hint={message?.tone === "ok" ? message.text : undefined}
            autoComplete="name"
          />
          <Button type="submit" variant="secondary" loading={busy} disabled={name.trim() === host.name} className="self-start">
            Save name
          </Button>
        </form>
        <dl className="facts self-start text-[14px]">
          <div>
            <dt>Signed in as</dt>
            <dd className="grid justify-items-start gap-1.5">
              <span className="break-all text-ink">{host.email}</span>
              {demo && <MockLabel>demo host account</MockLabel>}
            </dd>
          </div>
          <div>
            <dt>Session</dt>
            <dd>
              <Button variant="secondary" size="sm" onClick={signOut} loading={signingOut}>
                <Icon name="logout" /> Sign out
              </Button>
            </dd>
          </div>
        </dl>
      </div>
    </SettingsPanel>
  );
}
