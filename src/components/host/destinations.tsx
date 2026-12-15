"use client";
// Forfeit destinations: other Fiber nodes a host names as places kept bonds can go (for example a
// node a charity runs). Each is checked like the host's own node and needs a channel from Vowd's
// hub; the host picks one per event. Listed with status on the settings page, and at a glance on
// the overview.
import Link from "next/link";
import { useState, type FormEvent } from "react";
import type { ReactNode } from "react";
import { Button, Field, Hash } from "@/components/ui";
import type { DestinationDto, NodeTestResult } from "@/lib/shared/api";
import { ApiClientError } from "./api";
import { isDemoHostEmail } from "./demo-login";
import { destinationsApi } from "./destinations-api";
import { ConfirmDialog } from "./dialog";
import { RadioCards, SelectField } from "./form-controls";
import { Icon } from "./icon";
import { useHostSession } from "./session";
import { useResource } from "./use-resource";

const DESCRIPTION =
  "Send a no-show's bond to another Fiber node instead of your own, for example one a charity runs. Each destination is checked like your own node and needs a channel from Vowd's hub. You choose where kept bonds go for each event.";

export function useDestinations(enabled = true) {
  return useResource(enabled ? "destinations" : null, (signal) => destinationsApi.list(signal));
}

function errorText(err: unknown): string {
  return err instanceof ApiClientError ? err.message : "Something went wrong. Please try again.";
}

/** Status dots for one destination: is its node answering, is the hub's channel to it ready. */
export function DestinationChips({ d }: { d: DestinationDto }) {
  return (
    <>
      <span className={d.reachable ? "status-dot ok" : "status-dot bad"}>
        <i /> {d.reachable ? "Node answering" : "Node not answering"}
      </span>
      <span className={d.hubChannelReady ? "status-dot ok" : "status-dot warn"}>
        <i /> {d.hubChannelReady ? "Hub channel ready" : "Hub channel opening"}
      </span>
      {d.isDefault && <span className="pill tone-info">Default for new events</span>}
    </>
  );
}

/** A settings panel: mono title and the lead in the head, the content below. */
function Panel({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="ov-panel">
      <div className="panel-head">
        <div className="grid min-w-0 gap-1">
          <h2 className="panel-title">Destinations for kept bonds</h2>
          <p className="panel-sub max-w-3xl leading-relaxed">{DESCRIPTION}</p>
        </div>
        {actions}
      </div>
      <div className="panel-body">{children}</div>
    </section>
  );
}

function NoticeBox({ tone, title, children, role = "status" }: { tone: "info" | "bad" | "ok" | "neutral"; title?: string; children: ReactNode; role?: "status" | "alert" }) {
  const icon = tone === "bad" ? "alert" : tone === "ok" ? "check" : "info";
  return (
    <div className={`notice ${tone}`} role={role}>
      <Icon name={icon} />
      <div className="notice-body">
        {title && <p className="notice-title">{title}</p>}
        <div>{children}</div>
      </div>
    </div>
  );
}

function usage(d: DestinationDto): string {
  const holds = d.liveHolds === 1 ? "1 live hold" : `${d.liveHolds} live holds`;
  const events = d.eventsUsing === 1 ? "1 open event" : `${d.eventsUsing} open events`;
  return `${holds}, ${events}`;
}

/** The settings page section: list, default for new events, add form. */
export function DestinationsPanel() {
  const { host, csrf, refresh: refreshHost } = useHostSession();
  const demo = isDemoHostEmail(host.email);
  const list = useDestinations(!demo);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<DestinationDto | null>(null);

  if (demo) {
    return (
      <Panel>
        <NoticeBox tone="neutral">Demo host accounts use Vowd&apos;s demo node only. Sign in with your email to add destinations.</NoticeBox>
      </Panel>
    );
  }

  const destinations = list.data?.destinations ?? [];
  const defaultId = list.data?.defaultDestinationId ?? null;

  const setDefault = (value: string) => {
    setBusy("default");
    setError(null);
    destinationsApi.setDefault(value || null, csrf).then(
      () => {
        setBusy(null);
        list.refresh();
        refreshHost();
      },
      (err: unknown) => {
        setBusy(null);
        setError(errorText(err));
      },
    );
  };

  const remove = () => {
    if (!removing) return;
    setBusy(`remove:${removing.id}`);
    setError(null);
    destinationsApi.remove(removing.id, csrf).then(
      () => {
        setBusy(null);
        setRemoving(null);
        list.refresh();
        refreshHost();
      },
      (err: unknown) => {
        setBusy(null);
        setError(errorText(err));
      },
    );
  };

  return (
    <Panel>
      <div className="flex flex-col gap-5">
        {list.status === "error" && !list.data ? (
          <NoticeBox tone="bad" title="Could not load your destinations" role="alert">
            {errorText(list.error)}{" "}
            <button type="button" onClick={list.refresh} className="font-semibold underline underline-offset-2">
              Try again
            </button>
          </NoticeBox>
        ) : !list.data ? (
          <p className="loading">
            <Icon name="spinner" /> Loading destinations
          </p>
        ) : destinations.length === 0 ? (
          <p className="text-[14px] text-ink-2">No destinations yet. Kept bonds go to your own receiving node.</p>
        ) : (
          <ul className="flex flex-col gap-3" aria-label="Your destinations">
            {destinations.map((d) => (
              <li key={d.id} className="flex flex-col gap-3 rounded-[10px] border border-line bg-surface px-4 py-3.5 sm:flex-row sm:items-start sm:justify-between">
                <div className="flex min-w-0 flex-col gap-2.5">
                  <h3 className="break-words">{d.label}</h3>
                  <div className="flex flex-wrap items-center gap-2">
                    <DestinationChips d={d} />
                  </div>
                  <dl className="facts text-[13px]">
                    <div>
                      <dt>Node</dt>
                      <dd>
                        <Hash label="Node" value={d.nodePubkey} className="[&>span:first-child]:sr-only" />
                      </dd>
                    </div>
                    <div>
                      <dt>RPC address</dt>
                      <dd className="break-all font-mono text-[12.5px] text-ink-2">{d.nodeRpcUrl}</dd>
                    </div>
                    <div>
                      <dt>In use by</dt>
                      <dd>{usage(d)}</dd>
                    </div>
                  </dl>
                </div>
                <Button
                  variant="secondary"
                  className="w-full shrink-0 sm:w-auto"
                  disabled={busy !== null || d.liveHolds > 0 || d.eventsUsing > 0}
                  title={d.liveHolds > 0 || d.eventsUsing > 0 ? "In use by an open event or a live hold" : undefined}
                  onClick={() => {
                    setError(null);
                    setRemoving(d);
                  }}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}

        {destinations.length > 0 && (
          <SelectField
            id="default-destination"
            label="New events send kept bonds to"
            value={defaultId ?? ""}
            onChange={(e) => setDefault(e.target.value)}
            disabled={busy !== null}
            hint="Preselected when you create an event. Events you already made keep their own setting."
            className="sm:max-w-md"
          >
            <option value="">Your receiving node</option>
            {destinations.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
          </SelectField>
        )}

        {error && !removing && (
          <p role="alert" className="text-[12.5px] font-[550] text-kept">
            {error}
          </p>
        )}

        <AddDestinationForm
          onAdded={() => {
            list.refresh();
          }}
        />
      </div>

      <ConfirmDialog
        open={removing !== null}
        onClose={() => {
          setRemoving(null);
          setError(null);
        }}
        onConfirm={remove}
        title={`Remove ${removing?.label ?? "this destination"}?`}
        confirmLabel="Remove"
        danger
        busy={busy !== null && busy.startsWith("remove:")}
        error={removing ? error : null}
      >
        <p className="text-[14px] leading-relaxed text-ink-2">
          New events can no longer send kept bonds there. Holds already settled there stay there. You can add the node again later.
        </p>
      </ConfirmDialog>
    </Panel>
  );
}

function AddDestinationForm({ onAdded }: { onAdded: () => void }) {
  const { csrf } = useHostSession();
  const [label, setLabel] = useState("");
  const [rpcUrl, setRpcUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{ label?: string; rpcUrl?: string; token?: string }>({});
  const [result, setResult] = useState<(NodeTestResult & { hubChannelReady?: boolean; label?: string }) | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const errs: typeof fieldErrors = {};
    if (!label.trim()) errs.label = "Add a name guests will see, for example the organisation that runs the node.";
    else if (label.trim().length > 60) errs.label = "At most 60 characters.";
    try {
      const u = new URL(rpcUrl.trim());
      if (u.protocol !== "https:" && u.protocol !== "http:") errs.rpcUrl = "Use an http:// or https:// address.";
    } catch {
      errs.rpcUrl = "Enter the node's RPC address, for example https://node.example.org:8227";
    }
    if (!token.trim()) errs.token = "Paste the access token for that node.";
    setFieldErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    setError(null);
    setResult(null);
    destinationsApi.add({ label: label.trim(), rpcUrl: rpcUrl.trim(), token: token.trim() }, csrf).then(
      (res) => {
        setBusy(false);
        setResult({ ...res.result, label: res.destination?.label });
        if (res.destination) {
          setLabel("");
          setRpcUrl("");
          setToken("");
          onAdded();
        }
      },
      (err: unknown) => {
        setBusy(false);
        setError(errorText(err));
      },
    );
  };

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3 border-t border-line pt-5" aria-labelledby="add-destination-title">
      <h3 id="add-destination-title">Add a destination</h3>
      <div className="grid gap-3 lg:grid-cols-3">
        <Field
          id="dest-label"
          label="Name guests see"
          placeholder="Second receiving node"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          error={fieldErrors.label}
          maxLength={60}
          autoComplete="off"
          hint="Shown on the event page: A kept bond goes to this name."
        />
        <Field
          id="dest-rpc"
          label="RPC address"
          placeholder="https://node.example.org:8227"
          value={rpcUrl}
          onChange={(e) => setRpcUrl(e.target.value)}
          error={fieldErrors.rpcUrl}
          autoComplete="off"
          spellCheck={false}
        />
        <Field
          id="dest-token"
          label="Access token (invoices and node info only)"
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          error={fieldErrors.token}
          autoComplete="off"
          spellCheck={false}
          hint="It cannot open channels or send payments."
        />
      </div>
      {error && (
        <p role="alert" className="text-[12.5px] font-[550] text-kept">
          {error}
        </p>
      )}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
        <Button type="submit" loading={busy} className="w-full sm:w-auto">
          Test and add
        </Button>
        <p className="text-[12px] text-ink-3">The same test as your own node: a probe invoice is created and cancelled at once; nothing moves.</p>
      </div>
      {result && !result.ok && (
        <NoticeBox tone="bad" title="Connection test failed" role="alert">
          {result.error ?? "That node did not answer as expected."}
        </NoticeBox>
      )}
      {result?.ok && (
        <NoticeBox tone="ok" title={`Added ${result.label ?? "the destination"}`}>
          {result.hubChannelReady
            ? "Vowd's hub has a ready channel to it. You can choose it for your events now."
            : "Vowd's hub is opening a channel to it. You can choose it once the channel is ready; this takes a few minutes."}
        </NoticeBox>
      )}
    </form>
  );
}

/** The overview: the destinations at a glance, with status. Nothing when there are none. */
export function DestinationsStatusCard() {
  const { host } = useHostSession();
  const demo = isDemoHostEmail(host.email);
  const list = useDestinations(!demo);
  const destinations = list.data?.destinations ?? [];
  if (demo || destinations.length === 0) return null;
  return (
    <section className="ov-panel">
      <div className="panel-head">
        <h2 className="panel-title">Destinations for kept bonds</h2>
        <Link href="/host/settings#destinations" className="btn btn-ghost btn-sm">
          Manage <Icon name="arrow" />
        </Link>
      </div>
      <ul className="attention">
        {destinations.map((d) => (
          <li key={d.id} className="att-item">
            <h3 className="break-words">{d.label}</h3>
            <div className="row" style={{ gap: 6 }}>
              <DestinationChips d={d} />
            </div>
            <p>{usage(d)}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * The event form's choice of where kept bonds go: the host's own receiving node or one of their
 * destinations. Changing it on a live event is refused by the server while any hold is live.
 */
export function DestinationField({
  value,
  onChange,
  disabled,
  demo,
  published,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
  demo: boolean;
  published: boolean;
}) {
  const list = useDestinations(!demo);
  const destinations = list.data?.destinations ?? [];
  // A chosen destination stays listed even if the list has not loaded yet.
  const known = value === "" || destinations.some((d) => d.id === value);
  return (
    <RadioCards
      name="ev-destination"
      legend="If a guest does not show, the bond goes to"
      value={value}
      onChange={onChange}
      disabled={disabled}
      hint={
        demo
          ? "Demo host accounts use Vowd's demo node only."
          : published
            ? "You can change this while no guest's hold is live. A hold always settles on the node it was made on."
            : (
                <>
                  Add other nodes under{" "}
                  <Link href="/host/settings#destinations" className="font-medium underline underline-offset-2">
                    Settings
                  </Link>
                  .
                </>
              )
      }
      options={[
        { value: "", label: "Your receiving node", description: "Settled to your receiving node after the end plus grace." },
        ...destinations.map((d) => ({
          value: d.id,
          label: d.label,
          description: d.hubChannelReady ? "Settled to this node after the end plus grace." : "Vowd's hub is still opening a channel to this node.",
          disabled: !d.hubChannelReady && d.id !== value,
          badge: d.hubChannelReady ? undefined : <span className="pill tone-warn">Channel opening</span>,
        })),
        ...(known ? [] : [{ value, label: "A destination", description: "Loading" }]),
      ]}
    />
  );
}
