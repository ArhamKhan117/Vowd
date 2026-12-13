"use client";
// H2: how this host receives holds. Their own node (invoice-only access), Vowd's demo host node,
// or the labelled custodial fallback. On mainnet only the host's own node is offered. Lives on the
// settings page (/host/node redirects there): the current setup as label and value rows, then one
// card per option, the one in use outlined.
import { useState, type FormEvent, type ReactNode } from "react";
import { Button, Field, Hash, MockLabel, cx } from "@/components/ui";
import type { HostDto, NodeTestResult } from "@/lib/shared/api";
import { usePublicConfig } from "@/lib/client/public-config";
import { ApiClientError, hostApi } from "./api";
import { Icon } from "./icon";
import { useHostSession } from "./session";

type Busy = null | "connect" | "demo" | "fallback";

export function ReceivingSetup() {
  const { host, csrf, refresh } = useHostSession();
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<{ where: Busy; message: string } | null>(null);

  const run = (which: Exclude<Busy, null>, fn: () => Promise<unknown>, after?: (v: unknown) => void) => {
    setBusy(which);
    setError(null);
    fn().then(
      (v) => {
        setBusy(null);
        after?.(v);
        refresh();
      },
      (err: unknown) => {
        setBusy(null);
        setError({ where: which, message: err instanceof ApiClientError ? err.message : "Something went wrong. Please try again." });
      },
    );
  };

  const current = !host.mode ? null : host.mode === "fallback" ? "fallback" : host.isDemoNode ? "demo" : "own";
  // Vowd never holds a host's CKB on mainnet: no demo node and no fallback there.
  const custodyOptions = usePublicConfig()?.fiberMode !== "mainnet";

  return (
    <div className="flex flex-col gap-5">
      {host.mode ? (
        <CurrentSetup host={host} />
      ) : (
        <div className="notice neutral" role="status">
          <Icon name="info" />
          <div className="notice-body">
            <p className="notice-title">Not set up yet</p>
            <p>Pick one of the options below. You can save drafts until then; publishing needs a receiving node.</p>
          </div>
        </div>
      )}
      {host.mode === "host_node" && !host.hubChannelReady && (
        <div className="notice warn" role="status">
          <Icon name="clock" />
          <div className="notice-body">
            <p className="notice-title">Hub channel opening</p>
            <p>
              Vowd&apos;s hub is opening a private channel to {host.isDemoNode ? "the demo host node" : "your node"}, funded on the hub&apos;s side. Guests can hold seats once it is
              ready; this takes a few minutes.
            </p>
          </div>
        </div>
      )}

      <div className={cx("grid gap-4", custodyOptions && "lg:grid-cols-3")}>
        <OptionCard
          title="Connect your node"
          current={current === "own"}
          badge={<span className="pill tone-ok">Non-custodial</span>}
          description="Holds land on your own always-on Fiber node. A kept hold settles on your node."
        >
          <ConnectForm
            busy={busy === "connect"}
            error={error?.where === "connect" ? error.message : null}
            onSubmit={(rpcUrl, token, onResult) =>
              run(
                "connect",
                () => hostApi.connectNode({ rpcUrl, token }, csrf),
                (v) => onResult(v as NodeTestResult),
              )
            }
          />
        </OptionCard>

        {custodyOptions && (
          <OptionCard
            title="Use Vowd's demo host node"
            current={current === "demo"}
            badge={<MockLabel>receiving node operated by Vowd</MockLabel>}
            description="For trying Vowd today. A host node Vowd runs for you, on the same code path a real host's node uses."
            footer={
              <>
                {error?.where === "demo" && <InlineError message={error.message} />}
                <Button
                  variant={current === "demo" ? "secondary" : "primary"}
                  loading={busy === "demo"}
                  disabled={busy !== null || current === "demo"}
                  onClick={() => run("demo", () => hostApi.useDemoNode(csrf))}
                  className="w-full"
                >
                  {current === "demo" ? "In use" : "Use the demo host node"}
                </Button>
              </>
            }
          >
            <Bullets items={["Holds are received by a node on Vowd's server, labelled as such everywhere.", "Good for demos and judging; connect your own node for real events."]} />
          </OptionCard>
        )}

        {custodyOptions && (
          <OptionCard
            title="Start in fallback mode"
            current={current === "fallback"}
            badge={<span className="pill tone-warn">Custodial for forfeits</span>}
            description="Forfeits pass through Vowd: custodial. Holds are received by Vowd's hub, and a kept hold is forwarded to you."
            footer={
              <>
                {error?.where === "fallback" && <InlineError message={error.message} />}
                <Button
                  variant="secondary"
                  loading={busy === "fallback"}
                  disabled={busy !== null || current === "fallback"}
                  onClick={() => run("fallback", () => hostApi.useFallback(csrf))}
                  className="w-full"
                >
                  {current === "fallback" ? "In use" : "Start in fallback mode"}
                </Button>
              </>
            }
          >
            <Bullets items={["No node needed. Check-ins still release holds at once.", "Vowd briefly holds a no-show's bond before forwarding it to you."]} />
          </OptionCard>
        )}
      </div>
    </div>
  );
}

function Bullets({ items }: { items: string[] }) {
  return (
    <ul className="grid gap-1.5 text-[13.5px] leading-snug text-ink-2">
      {items.map((t) => (
        <li key={t} className="flex gap-2">
          <Icon name="check" className="mt-[2px] shrink-0 text-ink-3" />
          <span>{t}</span>
        </li>
      ))}
    </ul>
  );
}

function OptionCard({ title, description, badge, current, children, footer }: { title: string; description: string; badge: ReactNode; current: boolean; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className={cx("card flex flex-col", current && "!border-ink shadow-[0_0_0_1px_var(--color-ink)]")}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h3>{title}</h3>
        {current && <span className="pill tone-info">Current</span>}
      </div>
      <div className="mb-3">{badge}</div>
      <p className="mb-4 text-[13.5px] leading-relaxed text-ink-3">{description}</p>
      <div>{children}</div>
      {footer && <div className="mt-auto pt-4">{footer}</div>}
    </div>
  );
}

function InlineError({ message }: { message: string }) {
  return (
    <p role="alert" className="mb-3 text-[12.5px] font-[550] text-kept">
      {message}
    </p>
  );
}

function ConnectForm({ busy, error, onSubmit }: { busy: boolean; error: string | null; onSubmit: (rpcUrl: string, token: string, onResult: (r: NodeTestResult) => void) => void }) {
  const [rpcUrl, setRpcUrl] = useState("");
  const [token, setToken] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{ rpcUrl?: string; token?: string }>({});
  const [result, setResult] = useState<NodeTestResult | null>(null);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const errs: { rpcUrl?: string; token?: string } = {};
    try {
      const u = new URL(rpcUrl.trim());
      if (u.protocol !== "https:" && u.protocol !== "http:") errs.rpcUrl = "Use an http:// or https:// address.";
    } catch {
      errs.rpcUrl = "Enter your node's RPC address, for example https://node.example.com:8227";
    }
    if (!token.trim()) errs.token = "Paste the access token for your node.";
    setFieldErrors(errs);
    if (Object.keys(errs).length) return;
    setResult(null);
    onSubmit(rpcUrl.trim(), token.trim(), setResult);
  };

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3">
      <Field
        id="node-rpc"
        label="RPC address"
        placeholder="https://node.example.com:8227"
        value={rpcUrl}
        onChange={(e) => setRpcUrl(e.target.value)}
        error={fieldErrors.rpcUrl}
        autoComplete="off"
        spellCheck={false}
      />
      <Field
        id="node-token"
        label="Access token (invoices and node info only)"
        type="password"
        value={token}
        onChange={(e) => setToken(e.target.value)}
        error={fieldErrors.token}
        autoComplete="off"
        spellCheck={false}
        hint="A Biscuit token limited to creating, reading, cancelling and settling invoices, plus reading node info. It cannot open channels or send payments."
      />
      {error && <InlineError message={error} />}
      <Button type="submit" loading={busy} className="w-full">
        Test connection
      </Button>
      <p className="text-[12px] text-ink-3">If the test passes, Vowd saves the connection. The probe invoice is cancelled at once; nothing moves.</p>
      {result && <TestResult result={result} />}
    </form>
  );
}

function TestResult({ result }: { result: NodeTestResult }) {
  if (!result.ok) {
    return (
      <div className="notice bad" role="alert">
        <Icon name="alert" />
        <div className="notice-body">
          <p className="notice-title">Connection test failed</p>
          <p className="[overflow-wrap:anywhere]">{result.error ?? "Your node did not answer as expected."}</p>
        </div>
      </div>
    );
  }
  return (
    <div className="notice ok" role="status">
      <Icon name="check" />
      <div className="notice-body min-w-0 text-[13px]">
        <p className="notice-title">Connected</p>
        {result.pubkey && <Hash label="node_info pubkey" value={result.pubkey} />}
        {result.version && <p>Version {result.version}</p>}
        {result.network && <p>Network {result.network}</p>}
        <p>{result.probeInvoice === "created_and_cancelled" ? "Probe invoice created and cancelled" : "Probe invoice failed"}</p>
      </div>
    </div>
  );
}

/** The current receiving setup at a glance, in the words of its mode. */
function CurrentSetup({ host }: { host: HostDto }) {
  const fallback = host.mode === "fallback";
  const description = fallback
    ? "Fallback mode: holds are received by Vowd's hub, and a kept hold is forwarded to you. Forfeits pass through Vowd, so this mode is custodial."
    : host.isDemoNode
      ? "Holds are received by Vowd's demo host node, a node on Vowd's server. Check-ins release holds the same way; connect your own node to receive kept holds yourself."
      : "Holds are received by your node. Vowd can create, read, cancel and settle invoices on it, and read its node info. It cannot open channels or send payments.";
  return (
    <div className="grid gap-3 rounded-[10px] border border-line bg-sunken px-4 py-3.5">
      <div className="grid gap-1">
        <h3>Current setup</h3>
        <p className="max-w-3xl text-[13.5px] leading-relaxed text-ink-3">{description}</p>
      </div>
      <dl className="facts text-[13.5px]">
        <div>
          <dt>Receives holds</dt>
          <dd className="flex flex-wrap items-center gap-2">
            {fallback ? (
              <span className="pill tone-warn">Fallback (custodial for forfeits)</span>
            ) : host.isDemoNode ? (
              <>
                <span>Vowd&apos;s demo host node</span>
                <MockLabel>receiving node operated by Vowd</MockLabel>
              </>
            ) : (
              <span>Your own node</span>
            )}
          </dd>
        </div>
        {!fallback && (
          <div>
            <dt>Hub channel</dt>
            <dd>
              <span className={cx("status-dot", host.hubChannelReady ? "ok" : "warn")}>
                <i /> {host.hubChannelReady ? "Hub channel ready" : "Hub channel opening"}
              </span>
            </dd>
          </div>
        )}
        {!fallback && host.nodePubkey && (
          <div>
            <dt>Node</dt>
            <dd>
              <Hash label="Node" value={host.nodePubkey} className="[&>span:first-child]:sr-only" />
            </dd>
          </div>
        )}
        <div>
          <dt>Live holds</dt>
          <dd>Up to {host.liveHoldCap} live holds at once</dd>
        </div>
      </dl>
    </div>
  );
}
