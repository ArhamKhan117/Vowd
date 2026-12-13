"use client";
// A1: operations view behind the admin secret. Node health, channels with pending holds against
// Fiber's 125 cap, treasury against its floor, alarms, the last reconciliation, holds by state
// and the recent audit trail.
import { useEffect, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import "@/components/shell/console.css";
import { Hash, cx, useNow } from "@/components/ui";
import type { AdminOverviewDto } from "@/lib/shared/api";
import { formatCkb } from "@/lib/shared/units";
import { ApiClientError, adminApi } from "./api";
import { ErrorBlock, LoadingBlock } from "./blocks";
import { Icon } from "./icon";
import { holdStateLabel, humanize } from "./status";
import { formatRelative } from "./time";
import { useResource } from "./use-resource";
import { assetWords } from "@/lib/client/network";
import { formatBond } from "@/lib/shared/assets";

const TLC_CAP = 125;

export function AdminConsole() {
  const overview = useResource("admin-overview", (signal) => adminApi.overview(signal));
  const refresh = overview.refresh;
  const signedOut = overview.status === "error" && (overview.error.status === 401 || overview.error.status === 403);

  useEffect(() => {
    if (signedOut) return;
    const t = setInterval(refresh, 15_000);
    return () => clearInterval(t);
  }, [refresh, signedOut]);

  let body: ReactNode;
  if (signedOut) body = <AdminLogin onSignedIn={refresh} />;
  else if (overview.status === "error" && !overview.data)
    body = (
      <>
        <OpsHead />
        <ErrorBlock title="Could not load the overview" error={overview.error} onRetry={refresh} />
      </>
    );
  else if (!overview.data)
    body = (
      <>
        <OpsHead />
        <LoadingBlock label="Loading the overview" />
      </>
    );
  else body = <Overview data={overview.data} stale={overview.status === "error" ? overview.error : null} onRefresh={refresh} />;
  return (
    <div className="vc">
      <div className="wrap">{body}</div>
    </div>
  );
}

function OpsHead({ aside, children }: { aside?: ReactNode; children?: ReactNode }) {
  return (
    <div className="page-head">
      <div className="row">
        <span className="eyebrow">Operator console</span>
        <span className="spacer" />
        {aside}
      </div>
      <h1>Operations</h1>
      {children}
    </div>
  );
}

function AdminLogin({ onSignedIn }: { onSignedIn: () => void }) {
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!secret.trim()) {
      setError("Enter the admin secret.");
      return;
    }
    setBusy(true);
    setError(null);
    adminApi.login(secret.trim()).then(
      () => {
        setBusy(false);
        setSecret("");
        onSignedIn();
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof ApiClientError && (err.status === 401 || err.status === 403) ? "That secret is not right." : err instanceof Error ? err.message : "Could not sign in.");
      },
    );
  };
  return (
    <div className="mx-auto grid w-full max-w-[460px] gap-4 sm:pt-4">
      <section className="dialog" aria-labelledby="ops-title">
        <div className="grid gap-2">
          <span className="eyebrow">Operator console</span>
          <h1 id="ops-title" className="text-[24px] font-[580] tracking-[-0.025em]">
            Operations
          </h1>
          <p className="small muted">For Vowd operators. Sign in with the admin secret from the server configuration.</p>
        </div>
        <form onSubmit={submit} noValidate className="grid gap-3.5">
          <div className="field">
            <label htmlFor="admin-secret">Admin secret</label>
            <input
              id="admin-secret"
              type="password"
              autoComplete="current-password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              className={cx("min-h-11 text-[16px] sm:text-[14.5px]", error && "invalid")}
              aria-invalid={!!error}
              aria-describedby={error ? "admin-secret-error" : undefined}
            />
            {error && (
              <p id="admin-secret-error" className="error">
                {error}
              </p>
            )}
          </div>
          <button type="submit" className="btn btn-primary btn-lg w-full" disabled={busy}>
            <Icon name={busy ? "spinner" : "shield"} />
            Sign in
          </button>
        </form>
      </section>
    </div>
  );
}

const CHANNELS_SHOWN = 6;
const AUDIT_SHOWN = 20;

function Overview({ data, stale, onRefresh }: { data: AdminOverviewDto; stale: ApiClientError | null; onRefresh: () => void }) {
  const now = useNow(30_000);
  const [allChannels, setAllChannels] = useState<Record<string, boolean>>({});
  const [allAudit, setAllAudit] = useState(false);
  const openAlarms = data.alarms.filter((a) => a.clearedAt === null);
  const holdStates = Object.entries(data.holdsByState).sort((a, b) => b[1] - a[1]);
  const balance = data.treasury.balanceShannons !== null ? BigInt(data.treasury.balanceShannons) : null;
  const floor = BigInt(data.treasury.floorShannons);
  const low = balance !== null && balance < floor;
  const healthy = data.nodes.filter((n) => n.ok).length;
  const channelCount = data.nodes.reduce((sum, n) => sum + n.channels.length, 0);
  const pending = data.nodes.reduce((sum, n) => sum + n.channels.reduce((s, c) => s + c.pendingTlcs, 0), 0);
  const audit = allAudit ? data.recentAudit : data.recentAudit.slice(0, AUDIT_SHOWN);

  return (
    <div>
      <OpsHead
        aside={
          <>
            <span className={cx("status-dot", stale ? "warn" : "ok")}>
              <i className={stale ? undefined : "live-dot"} /> {stale ? "Not refreshing" : "Live"}
            </span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onRefresh}>
              <Icon name="refresh" /> Check again
            </button>
          </>
        }
      >
        <p className="muted">Node health, channels against Fiber&apos;s {TLC_CAP} pending cap, the treasury, holds and the audit trail. Refreshes every 15 seconds.</p>
      </OpsHead>

      <div className="grid gap-2.5">
        {stale && (
          <div className="notice warn" role="status">
            <Icon name="alert" />
            <div className="notice-body">
              <span className="notice-title">Showing the last overview we had</span>
              <span>{stale.message}</span>
            </div>
          </div>
        )}
        {openAlarms.length > 0 ? (
          openAlarms.map((a) => (
            <div key={a.id} className={cx("notice", a.level === "critical" ? "bad" : a.level === "warn" ? "warn" : "info")} role={a.level === "critical" ? "alert" : "status"}>
              <Icon name={a.level === "critical" || a.level === "warn" ? "alert" : "info"} />
              <div className="notice-body">
                <span className="notice-title">
                  {humanize(a.scope)} · {a.level}
                </span>
                <span>
                  {a.message} <span className="tiny muted">({formatRelative(a.raisedAt, now)})</span>
                </span>
              </div>
            </div>
          ))
        ) : (
          <div className="notice ok" role="status">
            <Icon name="check" />
            <div className="notice-body">No open alarms.</div>
          </div>
        )}
      </div>

      <dl className="stats mt-4" style={{ "--stats-cols": 4 } as CSSProperties}>
        <Figure label="Nodes healthy" value={`${healthy} of ${data.nodes.length}`} color={healthy < data.nodes.length ? "var(--bad)" : undefined} />
        <Figure label="Channels" value={channelCount} />
        <Figure label="Pending holds" value={pending} />
        <Figure label="Open alarms" value={openAlarms.length} color={openAlarms.length > 0 ? "var(--warn)" : undefined} />
      </dl>

      <section className="section">
        <div className="section-head">
          <h2>Nodes</h2>
          <span className="small muted">Busiest channels first: they are the ones nearing the cap.</span>
        </div>
        <div className="grid gap-4">
          {data.nodes.map((n) => {
            const channels = [...n.channels].sort((a, b) => b.pendingTlcs - a.pendingTlcs).slice(0, allChannels[n.name] ? undefined : CHANNELS_SHOWN);
            return (
              <article key={n.name} className="card grid gap-3.5">
                <div className="row justify-between">
                  <h3>{humanize(n.name)}</h3>
                  <span className={cx("status-dot", n.ok ? "ok" : "bad")}>
                    <i /> {n.ok ? "Healthy" : "Unreachable"}
                  </span>
                </div>
                {(n.pubkey || n.version) && (
                  <dl className="facts">
                    {n.pubkey && (
                      <div>
                        <dt>Pubkey</dt>
                        <dd>
                          <Hash value={n.pubkey} />
                        </dd>
                      </div>
                    )}
                    {n.version && (
                      <div>
                        <dt>Version</dt>
                        <dd className="mono">{n.version}</dd>
                      </div>
                    )}
                  </dl>
                )}
                {n.error && (
                  <div className="notice bad">
                    <Icon name="x" />
                    <div className="notice-body detail">{n.error}</div>
                  </div>
                )}
                {n.channels.length === 0 ? (
                  <p className="small muted">No channels reported.</p>
                ) : (
                  <div className="grid gap-2">
                    <div className="table-wrap">
                      <table className="data">
                        <caption className="sr-only">Channels of {humanize(n.name)}</caption>
                        <thead>
                          <tr>
                            <th scope="col">Peer</th>
                            <th scope="col">State</th>
                            <th scope="col">Local</th>
                            <th scope="col">Remote</th>
                            <th scope="col">Pending</th>
                          </tr>
                        </thead>
                        <tbody>
                          {channels.map((c, i) => (
                            <tr key={`${c.peer}-${i}`}>
                              <td>
                                <span className="inline-block w-max">
                                  <Hash value={c.peer} chars={6} />
                                </span>
                              </td>
                              <td>
                                <span className={cx("pill", c.state === "ChannelReady" ? "tone-ok" : "tone-warn")}>{c.state}</span>
                              </td>
                              <td className="num">{formatBond(c.localBalance, c.asset)}</td>
                              <td className="num">{formatBond(c.remoteBalance, c.asset)}</td>
                              <td>
                                <PendingMeter n={c.pendingTlcs} />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {n.channels.length > CHANNELS_SHOWN && (
                      <button type="button" className="btn btn-ghost btn-sm justify-self-start" onClick={() => setAllChannels((m) => ({ ...m, [n.name]: !m[n.name] }))}>
                        {allChannels[n.name] ? "Show fewer channels" : `Show all ${n.channels.length} channels`}
                      </button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </section>

      <div className="grid-2 section">
        <article className="card grid content-start gap-3.5">
          <div className="row justify-between">
            <h3>Treasury</h3>
            <span className={cx("status-dot", balance === null ? "" : low ? "warn" : "ok")}>
              <i /> {balance === null ? "Unknown" : low ? "Below the floor" : "Above the floor"}
            </span>
          </div>
          <p className="small muted -mt-1.5">Sends the {assetWords} that guests hold. New RSVPs are refused below the floor.</p>
          <dl className="stats" style={{ "--stats-cols": 2 } as CSSProperties}>
            <Figure label="Balance" value={balance !== null ? formatCkb(balance) : "Unknown"} color={low ? "var(--warn)" : undefined} />
            <Figure label="Floor" value={formatCkb(floor)} />
          </dl>
          {data.treasury.address && (
            <dl className="facts">
              <div>
                <dt>Address</dt>
                <dd>
                  <Hash value={data.treasury.address} chars={10} />
                </dd>
              </div>
            </dl>
          )}
          {low && (
            <div className="notice warn">
              <Icon name="alert" />
              <div className="notice-body">The treasury is below its floor. Top it up.</div>
            </div>
          )}
        </article>

        <article className="card grid content-start gap-3.5">
          <h3>Holds by state</h3>
          {holdStates.length === 0 ? (
            <p className="small muted">No holds yet.</p>
          ) : (
            <dl className="stats" style={{ "--stats-cols": Math.min(3, holdStates.length) } as CSSProperties}>
              {holdStates.map(([state, n]) => (
                <Figure key={state} label={holdStateLabel(state).label} value={n} />
              ))}
            </dl>
          )}
          <dl className="facts">
            <div>
              <dt>Last reconciliation</dt>
              <dd>
                {data.reconciliation ? (
                  <>
                    Rebuilt {data.reconciliation.rebuilt} {data.reconciliation.rebuilt === 1 ? "hold" : "holds"} from node state, {formatRelative(data.reconciliation.at, now)}.
                  </>
                ) : (
                  <span className="muted">None recorded.</span>
                )}
              </dd>
            </div>
          </dl>
        </article>
      </div>

      <section className="ov-panel section" aria-labelledby="ops-audit">
        <div className="panel-head row justify-between">
          <h2 id="ops-audit" className="panel-title">
            Recent audit <span className="side-count">{data.recentAudit.length || ""}</span>
          </h2>
        </div>
        {data.recentAudit.length === 0 ? (
          <div className="empty">
            <Icon name="log" className="icon-lg" />
            <h3>Nothing recorded yet</h3>
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="data">
                <caption className="sr-only">Recent audit entries</caption>
                <thead>
                  <tr>
                    <th scope="col">When</th>
                    <th scope="col">Action</th>
                    <th scope="col">Entity</th>
                    <th scope="col">Actor</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.map((r) => (
                    <tr key={`${r.at}-${r.entityId}-${r.action}`}>
                      <td className="muted">
                        <span title={new Date(r.at).toISOString()}>{formatRelative(r.at, now)}</span>
                      </td>
                      <td className="font-[560]">{humanize(r.action)}</td>
                      <td className="mono text-[12px]">
                        {r.entity}:{r.entityId.slice(0, 10)}
                      </td>
                      <td className="mono text-[12px]">{r.actor.length > 24 ? `${r.actor.slice(0, 24)}...` : r.actor}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {data.recentAudit.length > AUDIT_SHOWN && (
              <div className="border-t border-[var(--line)] px-3 py-2">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAllAudit((v) => !v)}>
                  {allAudit ? "Show fewer" : `Show all ${data.recentAudit.length}`}
                </button>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}

function Figure({ label, value, color }: { label: string; value: ReactNode; color?: string }) {
  return (
    <div className="stat">
      <dt className="label">{label}</dt>
      <dd className="value" style={color ? { color } : undefined}>
        {value}
      </dd>
    </div>
  );
}

/** Pending holds on one channel against the cap, as a short bar and a count. */
function PendingMeter({ n }: { n: number }) {
  const pct = Math.min(100, (n / TLC_CAP) * 100);
  const color = pct >= 80 ? "var(--bad)" : pct >= 50 ? "var(--warn)" : "var(--ok)";
  return (
    <span className="flex items-center gap-2">
      <span className="block h-1.5 w-20 overflow-hidden rounded-full bg-[var(--sunk)]" role="meter" aria-valuemin={0} aria-valuemax={TLC_CAP} aria-valuenow={n} aria-label={`Pending holds against the ${TLC_CAP} cap`}>
        <span className="block h-full rounded-full" style={{ width: `${pct}%`, background: color }} />
      </span>
      <span className="text-[var(--ink-2)]">
        {n} of {TLC_CAP}
      </span>
    </span>
  );
}
