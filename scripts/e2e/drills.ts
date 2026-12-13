// Failure drills against the running testnet e2e stack (scripts/e2e/stack.ts):
//   crash    M12b: the worker dies before a no-show settle; on restart it rebuilds every hold
//            from node state, then settles.
//   offline  M12a: the guest's browser is closed at the door; the scan releases the hold at once
//            on the host node and the guest's node shows it released when it reopens.
//   quorum   an event below its minimum seats is cancelled at the decision time; real holds return.
//   late     a scan after doors close admits the guest and the hold is kept at end plus grace.
//   destination  kept bonds go to a second receiving node the host registered (scripts/nodes/dest-node.ts);
//            the stack must trust its URL: VOWD_TRUSTED_NODE_RPC_URLS=http://127.0.0.1:41035
//   badge    a checked-in guest collects an attendance badge: the worker mints a Spore at the
//            guest wallet's address (checked by RPC) and the ticket links it on the CKB explorer.
//   stablecoin  a bond in the deployment's stablecoin (vUSD on testnet): two fresh guests get CKB
//            plus vUSD from the treasury and open vUSD channels; A is checked in (released, nothing
//            moved), B does not show (B's vUSD settles to the receiving node). Needs a stack on a
//            stablecoin hub (scripts/nodes/usd-nodes.ts) with VOWD_STABLECOIN=vusd.
// Usage: npx tsx scripts/e2e/drills.ts crash|offline|codes|quorum|late|destination|badge|stablecoin
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { loadEnv, rpc } from "../nodes/lib";
import { call, hubMultiaddr } from "../spikes/browser";
import { ASSETS, formatBond, udtTypeScript, type AssetId } from "../../src/lib/shared/assets";
import { BASE, ORIGIN, Guest, Host, check, createEvent, log, sleep } from "./testnet-journey";
import { approvalDrill, partialDrill, trustedDrill } from "./drills-rules";

const MIN = 60_000;
const run = Date.now().toString(36);
const results: Record<string, unknown> = { run };

/** This stack's worker lock: never another stack's worker (E2E_STACK names the stack). */
const WORKER_LOCK = process.env.E2E_STACK ? `data/e2e-${process.env.E2E_STACK}-worker.lock` : "data/e2e-worker.lock";

function workerPid(): number | null {
  if (!existsSync(WORKER_LOCK)) return null;
  const pid = Number(readFileSync(WORKER_LOCK, "utf8").trim());
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

function startWorker(): number {
  process.loadEnvFile(".env");
  const out = openSync(".fiber/e2e-worker-restarted.log", "a");
  const child = spawn("npx", ["tsx", "src/worker/main.ts"], {
    detached: true,
    stdio: ["ignore", out, out],
    env: {
      ...process.env,
      FIBER_MODE: "testnet",
      VOWD_DB_PATH: process.env.VOWD_DB_PATH ?? (process.env.E2E_STACK ? `./data/e2e-${process.env.E2E_STACK}-testnet.db` : "./data/e2e-testnet.db"),
      VOWD_PUBLIC_URL: BASE,
      MAIL_PROVIDER: "dev",
      VOWD_WORKER_LOCK: process.env.E2E_STACK ? `./data/e2e-${process.env.E2E_STACK}-worker.lock` : "./data/e2e-worker.lock",
      VOWD_WORKER_HEALTH_PORT: process.env.E2E_HEALTH_PORT ?? "41051",
    },
  });
  child.unref();
  return child.pid!;
}

async function crash(): Promise<void> {
  const host = new Host();
  await host.login(`drill-host-${run}@example.org`);
  await host.req("POST", "/api/host/demo-node", {});
  const now = Date.now();
  const ev = await createEvent(host, {
    title: `Drill crash ${run}`,
    startsAt: now + 1 * MIN,
    endsAt: now + 4 * MIN,
    timezone: "UTC",
    kind: "in_person",
    place: "Drill room",
    capacity: 2,
    bondCkb: 10,
    releaseCutoffAt: now + 0.5 * MIN,
    graceMinutes: 0,
  });
  const g = new Guest("Guest W", "e2e-guest-x");
  try {
    await g.rsvp(ev.slug);
    await g.setupWallet();
    const l = await g.lock();
    results.crash_hold = l.paymentHash;
    await g.close();
    while (Date.now() < now + 1 * MIN + 5000) await sleep(2000);
    await host.req("POST", `/api/host/events/${ev.id}/confirm-held`, {});
    log("host confirmed the event took place; guest W never checks in");

    const pid = workerPid();
    check(pid, "e2e worker is running before the crash");
    process.kill(pid!, "SIGKILL");
    log(`worker ${pid} killed with SIGKILL (simulated crash)`);
    while (Date.now() < now + 4 * MIN + 30_000) await sleep(5000);
    const during = await g.api<{ status: string; hold: { state: string } }>("GET", `/api/rsvps/${g.rsvpId}`);
    check(during.status === "held", `while the worker is down the no-show hold stays held (${during.hold.state}), nothing settled`);

    const newPid = startWorker();
    log(`worker restarted (pid ${newPid})`);
    let dash: { reconciliation: { at: number; rebuilt: number; message: string } | null } | null = null;
    for (let i = 0; i < 30; i++) {
      await sleep(2000);
      dash = await host.req("GET", `/api/host/events/${ev.id}/dashboard`);
      if (dash?.reconciliation && dash.reconciliation.at > now + 4 * MIN) break;
    }
    check(dash?.reconciliation && dash.reconciliation.at > now + 4 * MIN, `dashboard shows "${dash?.reconciliation?.message}" after the restart`);
    results.reconciliation = dash?.reconciliation;
    let t = await g.api<{ status: string; hold: { state: string } }>("GET", `/api/rsvps/${g.rsvpId}`);
    for (let i = 0; i < 40 && t.status !== "kept"; i++) {
      await sleep(3000);
      t = await g.api("GET", `/api/rsvps/${g.rsvpId}`);
    }
    check(t.status === "kept", `after reconciliation the no-show hold is settled (${t.hold.state})`);
    await g.openWallet();
    let st = "";
    for (let i = 0; i < 30 && st !== "Success"; i++) {
      await sleep(1000);
      st = await g.paymentStatus(l.paymentHash);
    }
    check(st === "Success", "guest node reports Success after reopening");
  } finally {
    await g.close();
  }
}

async function offline(): Promise<void> {
  const host = new Host();
  await host.login(`drill-host-${run}@example.org`);
  await host.req("POST", "/api/host/demo-node", {});
  const now = Date.now();
  const ev = await createEvent(host, {
    title: `Drill offline door ${run}`,
    startsAt: now + 2 * MIN,
    endsAt: now + 60 * MIN,
    timezone: "UTC",
    kind: "in_person",
    place: "Drill room",
    capacity: 2,
    bondCkb: 10,
    releaseCutoffAt: now + 1 * MIN,
    graceMinutes: 60,
  });
  const g = new Guest("Guest V", "e2e-guest-x");
  try {
    await g.rsvp(ev.slug);
    await g.setupWallet();
    const l = await g.lock();
    const ticket = await g.api<{ ticketQr: string }>("GET", `/api/rsvps/${g.rsvpId}`);
    await g.close();
    log("guest V's browser is closed (offline at the door)");
    const link = await host.req<{ url: string }>("POST", `/api/host/events/${ev.id}/door-links`, { label: "Door 1" });
    const token = link.url.split("/door/")[1]!;
    const t0 = Date.now();
    const res = await fetch(`${BASE}/api/door/${token}/scan`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ qr: ticket.ticketQr }) });
    const scan = (await res.json()) as { result: string; releaseStatus?: string };
    check(scan.result === "checked_in", `scan checks the offline guest in (${scan.releaseStatus}, ${Date.now() - t0} ms)`);
    await sleep(20_000);
    await g.openWallet();
    const r0 = Date.now();
    let st = "";
    for (let i = 0; i < 40 && st !== "Failed"; i++) {
      await sleep(500);
      st = await g.paymentStatus(l.paymentHash);
    }
    check(st === "Failed", `on reopening, the guest's node shows the hold released (${Date.now() - r0} ms after restart)`);
    const t = await g.api<{ status: string }>("GET", `/api/rsvps/${g.rsvpId}`);
    check(t.status === "checked_in", "ticket reads checked in");
  } finally {
    await g.close();
  }
}

/**
 * Codes and waitlist on testnet: capacity 1, guest A holds, guest B waits; A releases for free
 * before the cutoff (hold cancelled, nothing moves), B is offered the seat, claims it and locks;
 * B checks in with the host's rotating online code, then sends the "still here" code from a
 * later window.
 */
async function codes(): Promise<void> {
  const { codeCheckinMessage } = await import("../../src/lib/shared/signing");
  const host = new Host();
  await host.login(`drill-host-${run}@example.org`);
  await host.req("POST", "/api/host/demo-node", {});
  const now = Date.now();
  const ev = await createEvent(host, {
    title: `Drill online codes ${run}`,
    startsAt: now + 6 * MIN,
    endsAt: now + 60 * MIN,
    timezone: "UTC",
    kind: "online",
    callLink: "https://meet.jit.si/vowd-drill",
    capacity: 1,
    bondCkb: 10,
    releaseCutoffAt: now + 5 * MIN,
    graceMinutes: 60,
  });
  const a = new Guest("Guest A", "e2e-guest-x");
  const b = new Guest("Guest B", "e2e-guest-y");
  try {
    check((await a.rsvp(ev.slug)).state === "reserved", "guest A takes the only seat");
    check((await b.rsvp(ev.slug)).state === "waitlisted", "guest B joins the waitlist");
    await a.setupWallet();
    const la = await a.lock();
    // Free release before the cutoff: the hold is cancelled on the host node; nothing moves.
    const t0 = Date.now();
    await a.api("POST", `/api/rsvps/${a.rsvpId}/release`, {});
    let st = "";
    for (let i = 0; i < 40 && st !== "Failed"; i++) {
      await sleep(250);
      st = await a.paymentStatus(la.paymentHash);
    }
    check(st === "Failed", `free release: guest A's node shows the hold released ${Date.now() - t0} ms after the request`);
    results.freeReleaseMs = Date.now() - t0;
    await a.close();
    // The freed seat is offered to B, who claims it and locks on the existing channel.
    let tb = await b.api<{ status: string; offerExpiresAt: number | null }>("GET", `/api/rsvps/${b.rsvpId}`);
    for (let i = 0; i < 20 && tb.status !== "offered"; i++) {
      await sleep(1000);
      tb = await b.api("GET", `/api/rsvps/${b.rsvpId}`);
    }
    check(tb.status === "offered" && !!tb.offerExpiresAt, `guest B is offered the seat until ${new Date(tb.offerExpiresAt ?? 0).toISOString()}`);
    await b.api("POST", `/api/offers/${b.rsvpId}/claim`, {});
    await b.setupWallet();
    const lb = await b.lock();
    // Online code check-in once the check-in window opens (30 min before the start).
    const code1 = await host.req<{ code: string; rotatesAt: number }>("GET", `/api/host/events/${ev.id}/online-code`);
    const n1 = await b.api<{ nonce: string }>("POST", `/api/rsvps/${b.rsvpId}/code-nonce`, { purpose: "online_code" });
    const sig1 = await b.sign(codeCheckinMessage({ ticketId: b.ticketId, code: code1.code, nonce: n1.nonce, purpose: "online_code" }));
    const t1 = Date.now();
    await b.api("POST", `/api/rsvps/${b.rsvpId}/code`, { code: code1.code, nonce: n1.nonce, signature: sig1, purpose: "online_code" });
    st = "";
    for (let i = 0; i < 40 && st !== "Failed"; i++) {
      await sleep(250);
      st = await b.paymentStatus(lb.paymentHash);
    }
    check(st === "Failed", `online code check-in: guest B's hold released ${Date.now() - t1} ms after the code was sent`);
    results.onlineCodeReleaseMs = Date.now() - t1;
    // "Still here" needs a code from a later window.
    while (Date.now() < code1.rotatesAt + 2000) await sleep(2000);
    const code2 = await host.req<{ code: string }>("GET", `/api/host/events/${ev.id}/online-code`);
    const n2 = await b.api<{ nonce: string }>("POST", `/api/rsvps/${b.rsvpId}/code-nonce`, { purpose: "stayed" });
    const sig2 = await b.sign(codeCheckinMessage({ ticketId: b.ticketId, code: code2.code, nonce: n2.nonce, purpose: "stayed" }));
    await b.api("POST", `/api/rsvps/${b.rsvpId}/code`, { code: code2.code, nonce: n2.nonce, signature: sig2, purpose: "stayed" });
    const finalB = await b.api<{ status: string; checkin: { method: string; stayedAt: number | null } | null }>("GET", `/api/rsvps/${b.rsvpId}`);
    check(finalB.status === "checked_in" && finalB.checkin?.method === "online_code" && !!finalB.checkin.stayedAt, "guest B is checked in by online code and marked as still here");
    const log = (await (await fetch(`${BASE}/api/log/${ev.slug}`)).json()) as { verified: boolean; entries: { method: string; outcome: string }[] };
    check(log.verified, `attendance log verifies (${log.entries.map((e) => `${e.method}:${e.outcome}`).join(", ")})`);
  } finally {
    await a.close();
    await b.close();
  }
}

/**
 * Minimum seats on testnet: an event needs 2 held seats by its decision time and gets 1. At the
 * decision time the worker cancels the event: the real hold is released (the guest's own node sees
 * the payment fail back), the ticket says so and the signed log records quorum_not_met.
 */
async function quorum(): Promise<void> {
  const host = new Host();
  await host.login(`drill-quorum-host-${run}@example.org`);
  await host.req("POST", "/api/host/demo-node", {});
  const now = Date.now();
  const ev = await createEvent(host, {
    title: `Drill quorum ${run}`,
    startsAt: now + 30 * MIN,
    endsAt: now + 90 * MIN,
    timezone: "UTC",
    kind: "in_person",
    place: "Drill room",
    capacity: 4,
    bondCkb: 10,
    releaseCutoffAt: now + 20 * MIN,
    graceMinutes: 60,
    quorumMin: 2,
    quorumDecideAt: now + 5 * MIN,
  });
  const g = new Guest("Guest Q", "e2e-guest-q");
  try {
    await g.rsvp(ev.slug);
    await g.setupWallet();
    const l = await g.lock();
    results.quorum_hold = l.paymentHash;
    const before = await g.api<{ status: string }>("GET", `/api/rsvps/${g.rsvpId}`);
    check(before.status === "held", `guest Q holds 1 of the 2 seats needed (${before.status})`);
    while (Date.now() < now + 5 * MIN) await sleep(2000);
    const t0 = Date.now();
    let st = "";
    for (let i = 0; i < 120 && st !== "Failed"; i++) {
      await sleep(1000);
      st = await g.paymentStatus(l.paymentHash);
    }
    check(st === "Failed", `at the decision time the hold is released on the guest's node (${Math.round((Date.now() - t0) / 1000)} s after the decision time)`);
    const t = await g.api<{ status: string; hold: { state: string } | null }>("GET", `/api/rsvps/${g.rsvpId}`);
    check(t.hold?.state === "cancelled", `the hold is cancelled, nothing moved (ticket ${t.status})`);
    const pub = (await (await fetch(`${BASE}/api/events/${ev.slug}`)).json()) as { status: string };
    check(pub.status === "cancelled", "the event is cancelled for not reaching its minimum");
    const logRes = (await (await fetch(`${BASE}/api/log/${ev.slug}`)).json()) as { verified: boolean; entries: { method: string; outcome: string }[] };
    const entries = logRes.entries.map((e) => `${e.method}:${e.outcome}`);
    check(logRes.verified && entries.some((e) => e.startsWith("quorum_not_met")), `attendance log verifies and records it (${entries.join(", ")})`);
  } finally {
    await g.close();
  }
}

/**
 * Late arrivals on testnet: doors close after the start. Guest O is scanned on time (released at
 * once); guest L is scanned after doors close (admitted, hold kept). At end plus grace the worker
 * settles L's hold through the late path: L's own node reports Success, O's reports Failed.
 */
async function late(): Promise<void> {
  const host = new Host();
  await host.login(`drill-late-host-${run}@example.org`);
  await host.req("POST", "/api/host/demo-node", {});
  const now = Date.now();
  const ev = await createEvent(host, {
    title: `Drill late arrival ${run}`,
    startsAt: now + 6 * MIN,
    endsAt: now + 9 * MIN,
    timezone: "UTC",
    kind: "in_person",
    place: "Drill room",
    capacity: 4,
    bondCkb: 10,
    releaseCutoffAt: now + 5 * MIN,
    graceMinutes: 0,
    doorsCloseAt: now + 7 * MIN,
  });
  // Fresh wallets each run: two first-time guests opening channels at the same moment.
  const o = new Guest("Guest O", `e2e-guest-o-${run}`);
  const lg = new Guest("Guest L", `e2e-guest-l-${run}`);
  try {
    await Promise.all([o.rsvp(ev.slug), lg.rsvp(ev.slug)]);
    await Promise.all([o.setupWallet(), lg.setupWallet()]);
    const [lo, ll] = await Promise.all([o.lock(), lg.lock()]);
    results.late_on_time_hold = lo.paymentHash;
    results.late_hold = ll.paymentHash;
    const link = await host.req<{ url: string }>("POST", `/api/host/events/${ev.id}/door-links`, { label: "Door 1" });
    const token = link.url.split("/door/")[1]!;
    const scan = async (gu: Guest) => {
      const tk = await gu.api<{ ticketQr: string }>("GET", `/api/rsvps/${gu.rsvpId}`);
      const res = await fetch(`${BASE}/api/door/${token}/scan`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ qr: tk.ticketQr }) });
      return (await res.json()) as { result: string; releaseStatus?: string };
    };
    while (Date.now() < now + 6 * MIN + 5000) await sleep(2000);
    const so = await scan(o);
    check(so.result === "checked_in", `guest O scanned before doors close is checked in (${so.releaseStatus})`);
    while (Date.now() < now + 7 * MIN + 5000) await sleep(2000);
    const sl = await scan(lg);
    check(sl.result === "admitted_late", `guest L scanned after doors close is admitted late (${sl.result})`);
    const afterScan = await lg.api<{ status: string; hold: { state: string } | null }>("GET", `/api/rsvps/${lg.rsvpId}`);
    check(afterScan.hold?.state === "held", `guest L's hold stays held at the door (${afterScan.status})`);

    let stO = "";
    for (let i = 0; i < 40 && stO !== "Failed"; i++) {
      await sleep(500);
      stO = await o.paymentStatus(lo.paymentHash);
    }
    check(stO === "Failed", "guest O's node shows the on-time hold released");
    while (Date.now() < now + 9 * MIN + 5000) await sleep(5000);
    const t0 = Date.now();
    let stL = "";
    for (let i = 0; i < 180 && stL !== "Success"; i++) {
      await sleep(1000);
      stL = await lg.paymentStatus(ll.paymentHash);
    }
    check(stL === "Success", `guest L's hold is kept at end plus grace (${Math.round((Date.now() - t0) / 1000)} s after the end)`);
    const final = await lg.api<{ status: string; hold: { state: string } | null }>("GET", `/api/rsvps/${lg.rsvpId}`);
    check(final.hold?.state === "settled", `guest L's ticket reads ${final.status}, hold settled`);
    const logRes = (await (await fetch(`${BASE}/api/log/${ev.slug}`)).json()) as { verified: boolean; entries: { method: string; outcome: string }[] };
    const entries = logRes.entries.map((e) => `${e.method}:${e.outcome}`);
    check(logRes.verified && entries.some((e) => e.endsWith(":admitted_late")) && entries.includes("late_arrival:kept"), `attendance log verifies (${entries.join(", ")})`);
  } finally {
    await o.close();
    await lg.close();
  }
}

/**
 * Forfeit destinations on testnet. The host registers the local "dest" node as a destination and
 * makes it the default for new events. Guest A holds a seat at an event on the host's own node
 * made before that, and at a new event whose kept bonds go to the destination; guest B holds a
 * seat at the new event only. A is checked in at both (each hold released on its own node), B
 * does not show: B's hold is settled on the destination node (its invoice Paid, the hub's
 * channel balance moved to it), never on the host's node.
 */
async function destination(): Promise<void> {
  const { DEST, DEST_RPC_URL, destToken } = await import("../nodes/dest-node");
  const { NODES, rpc } = await import("../nodes/lib");
  const token = destToken();
  const destInfo = await rpc<{ pubkey: string }>(DEST.rpcPort, "node_info", [], token);
  const hubSide = async () => {
    const chans = (await rpc<{ channels: { state: { state_name: string } | string; local_balance: string; remote_balance: string }[] }>(NODES.hub.rpcPort, "list_channels", [{ pubkey: destInfo.pubkey }])).channels;
    const ready = chans.filter((c) => (typeof c.state === "string" ? c.state : c.state.state_name) === "ChannelReady");
    return { local: ready.reduce((n, c) => n + BigInt(c.local_balance), 0n), remote: ready.reduce((n, c) => n + BigInt(c.remote_balance), 0n) };
  };
  const invoiceOn = async (port: number, tok: string | undefined, hash: string) =>
    rpc<{ status: string }>(port, "get_invoice", [{ payment_hash: hash }], tok).then(
      (r) => r.status,
      (e: unknown) => `error: ${(e as Error).message}`,
    );

  const host = new Host();
  await host.login(`drill-dest-host-${run}@example.org`);
  await host.req("POST", "/api/host/demo-node", {});
  const now = Date.now();
  const timing = { startsAt: now + 8 * MIN, endsAt: now + 11 * MIN, timezone: "UTC", kind: "in_person", place: "Drill room", capacity: 4, bondCkb: 10, releaseCutoffAt: now + 7 * MIN, graceMinutes: 0 };
  // Made before any destination exists: kept bonds go to the host's own (demo) node.
  const own = await createEvent(host, { title: `Drill own node ${run}`, ...timing });

  const t0 = Date.now();
  const added = await host.req<{ result: { ok: boolean; hubChannelReady?: boolean; error?: string }; destination: { id: string; label: string } | null }>("POST", "/api/host/destinations", {
    label: "Second receiving node",
    rpcUrl: DEST_RPC_URL,
    token,
  });
  check(added.result.ok && added.destination, `destination registered after the connection test (${Date.now() - t0} ms; ${added.result.error ?? "ok"})`);
  check(added.result.hubChannelReady === true, "the hub's channel to the destination is ready");
  const destId = added.destination!.id;
  await host.req("PATCH", "/api/host/destinations", { destinationId: destId });
  const ev = await createEvent(host, { title: `Drill destination ${run}`, ...timing });
  const evDto = await host.req<{ destinationId: string | null }>("GET", `/api/host/events/${ev.id}`);
  check(evDto.destinationId === destId, "a new event takes the host's default destination");
  const pub = (await (await fetch(`${BASE}/api/events/${ev.slug}`)).json()) as { keptBondGoesTo?: { kind: string; label: string } };
  check(pub.keptBondGoesTo?.label === "Second receiving node", `the event page says where a kept bond goes (${JSON.stringify(pub.keptBondGoesTo)})`);
  results.destination_id = destId;

  const a = new Guest("Guest A", `e2e-guest-a-${run}`);
  const b = new Guest("Guest B", `e2e-guest-b-${run}`);
  try {
    await Promise.all([a.rsvp(own.slug), b.rsvp(ev.slug)]);
    await Promise.all([a.setupWallet(), b.setupWallet()]);
    const [ha1, hb] = await Promise.all([a.lock(), b.lock()]);
    const qrOf = async (g: Guest) => (await g.api<{ ticketQr: string }>("GET", `/api/rsvps/${g.rsvpId}`)).ticketQr;
    const a1Qr = await qrOf(a);
    // A's second RSVP, in the same browser: the wallet and its channel are reused (one tap).
    const wallet = await a.api<{ nodePubkey: string; ckbAddress: string }>("GET", `/api/guest-nodes/${a.nodeId}`);
    await a.rsvp(ev.slug);
    const again = await a.api<{ id: string; state: string }>("POST", "/api/guest-nodes", { rsvpId: a.rsvpId, nodePubkey: wallet.nodePubkey, ckbAddress: wallet.ckbAddress });
    check(again.state === "ready", `A's wallet is reused for the second RSVP (${again.state})`);
    const ha2 = await a.lock();
    results.own_node_hold = ha1.paymentHash;
    results.dest_holds = [ha2.paymentHash, hb.paymentHash];

    const hostToken = process.env.HOST_NODE_TOKEN;
    check((await invoiceOn(NODES.host.rpcPort, hostToken, ha1.paymentHash)) === "Received", "A's first hold is on the host's own node");
    for (const h of [ha2.paymentHash, hb.paymentHash]) {
      check((await invoiceOn(DEST.rpcPort, token, h)) === "Received", `hold ${h.slice(0, 10)} is on the destination node`);
      check((await invoiceOn(NODES.host.rpcPort, hostToken, h)).startsWith("error"), `hold ${h.slice(0, 10)} is not on the host's node`);
    }

    // The default changes back; the event's destination cannot change while holds are live.
    await host.req("PATCH", "/api/host/destinations", { destinationId: null });
    const refused = await host.req("PATCH", `/api/host/events/${ev.id}`, { destinationId: null }).then(
      () => "changed",
      (e: unknown) => String((e as Error).message),
    );
    check(/409/.test(refused) && /live_holds/.test(refused), "the event's destination cannot change while holds are live");

    const door = async (id: string) => (await host.req<{ url: string }>("POST", `/api/host/events/${id}/door-links`, { label: "Door 1" })).url.split("/door/")[1]!;
    const scan = async (tok: string, qr: string) => {
      const res = await fetch(`${BASE}/api/door/${tok}/scan`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ qr }) });
      return (await res.json()) as { result: string; releaseStatus?: string };
    };
    const [ownDoor, evDoor] = await Promise.all([door(own.id), door(ev.id)]);
    while (Date.now() < timing.startsAt + 5000) await sleep(2000);

    const s1 = await scan(ownDoor, a1Qr);
    check(s1.result === "checked_in", `A checked in at the own-node event after the default changed (${s1.releaseStatus})`);
    check((await invoiceOn(NODES.host.rpcPort, hostToken, ha1.paymentHash)) === "Cancelled", "A's first hold is cancelled on the host's own node");
    const s2 = await scan(evDoor, await qrOf(a));
    check(s2.result === "checked_in", `A checked in at the destination event (${s2.releaseStatus})`);
    check((await invoiceOn(DEST.rpcPort, token, ha2.paymentHash)) === "Cancelled", "A's second hold is cancelled on the destination node");
    let st1 = "";
    let st2 = "";
    for (let i = 0; i < 40 && (st1 !== "Failed" || st2 !== "Failed"); i++) {
      await sleep(500);
      [st1, st2] = await Promise.all([a.paymentStatus(ha1.paymentHash), a.paymentStatus(ha2.paymentHash)]);
    }
    check(st1 === "Failed" && st2 === "Failed", "A's node shows both holds released, nothing moved");

    const before = await hubSide();
    while (Date.now() < timing.endsAt + 5000) await sleep(5000);
    const tEnd = Date.now();
    let stB = "";
    for (let i = 0; i < 180 && stB !== "Success"; i++) {
      await sleep(1000);
      stB = await b.paymentStatus(hb.paymentHash);
    }
    check(stB === "Success", `B's hold is kept at end plus grace (${Math.round((Date.now() - tEnd) / 1000)} s after the end)`);
    check((await invoiceOn(DEST.rpcPort, token, hb.paymentHash)) === "Paid", "B's invoice is Paid on the destination node");
    const after = await hubSide();
    const moved = before.local - after.local;
    check(moved === 10n * 100_000_000n && after.remote - before.remote === moved, `the hub's channel moved ${Number(moved) / 1e8} CKB to the destination`);
    results.hub_to_dest_moved_ckb = Number(moved) / 1e8;
    const final = await b.api<{ status: string; hold: { state: string } | null }>("GET", `/api/rsvps/${b.rsvpId}`);
    check(final.hold?.state === "settled", `B's ticket reads ${final.status}, hold settled`);
    const logRes = (await (await fetch(`${BASE}/api/log/${ev.slug}`)).json()) as { verified: boolean; entries: { method: string; outcome: string }[] };
    const entries = logRes.entries.map((e) => `${e.method}:${e.outcome}`);
    check(logRes.verified && entries.includes("door_scan:released") && entries.includes("no_show:kept"), `attendance log verifies (${entries.join(", ")})`);
  } finally {
    await a.close();
    await b.close();
  }
}

/**
 * Attendance badge on testnet. A fresh guest holds a seat and is scanned in; the ticket offers a
 * badge; the guest taps Collect; the worker creates the event's Spore cluster, then mints the
 * badge into the guest wallet's CKB address. The cell is read back by RPC, and the ticket page,
 * the log's badge section and the explorer page the ticket links to are screenshotted.
 */
async function badge(): Promise<void> {
  const host = new Host();
  await host.login(`drill-badge-host-${run}@example.org`);
  await host.req("POST", "/api/host/demo-node", {});
  const now = Date.now();
  const ev = await createEvent(host, {
    title: `Drill badge ${run}`,
    startsAt: now + 3 * MIN,
    endsAt: now + 60 * MIN,
    timezone: "UTC",
    kind: "in_person",
    place: "Drill room",
    capacity: 2,
    bondCkb: 10,
    releaseCutoffAt: now + 2 * MIN,
    graceMinutes: 0,
    offerBadges: true,
  });
  type BadgeView = { state: string; sporeId: string | null; txHash: string | null; explorerUrl: string | null; txUrl: string | null; logUrl: string } | null;
  type TicketView = { status: string; ticketQr: string; badge?: BadgeView };
  // A fresh wallet each run; E2E_BADGE_PROFILE reuses one (no new gift or channel) for reruns.
  const g = new Guest("Guest B", process.env.E2E_BADGE_PROFILE ?? `e2e-guest-b-${run}`);
  try {
    await g.rsvp(ev.slug);
    await g.setupWallet();
    await g.lock();
    const before = await g.api<TicketView>("GET", `/api/rsvps/${g.rsvpId}`);
    check((before.badge ?? null) === null, "no badge is offered before check-in");
    const early = await fetch(`${BASE}/api/rsvps/${g.rsvpId}/badge`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "x-vowd-rsvp-secret": g.secret }, body: "{}" });
    check(early.status === 409, `collecting before check-in is refused (${early.status})`);

    const link = await host.req<{ url: string }>("POST", `/api/host/events/${ev.id}/door-links`, { label: "Door 1" });
    const token = link.url.split("/door/")[1]!;
    const scan = (await (await fetch(`${BASE}/api/door/${token}/scan`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ qr: before.ticketQr }) })).json()) as { result: string };
    check(scan.result === "checked_in", "guest B is checked in at the door");
    const offered = await g.api<TicketView>("GET", `/api/rsvps/${g.rsvpId}`);
    check(offered.badge?.state === "available", "the ticket offers the badge (nothing minted without the tap)");

    const t0 = Date.now();
    const asked = await g.api<TicketView>("POST", `/api/rsvps/${g.rsvpId}/badge`, {});
    check(asked.badge?.state === "collecting", "after the tap the ticket shows the badge collecting");
    const again = await g.api<TicketView>("POST", `/api/rsvps/${g.rsvpId}/badge`, {});
    check(again.badge?.state === "collecting", "a second tap is the same badge");
    let t = asked;
    for (let i = 0; i < 120 && t.badge?.state !== "minted"; i++) {
      await sleep(5000);
      t = await g.api<TicketView>("GET", `/api/rsvps/${g.rsvpId}`);
    }
    const b = t.badge!;
    check(b.state === "minted" && b.sporeId && b.txHash && b.explorerUrl, `badge minted ${Math.round((Date.now() - t0) / 1000)} s after the tap (tx ${b.txHash})`);
    results.badge_mint_s = Math.round((Date.now() - t0) / 1000);
    results.badge_tx = b.txHash;
    results.badge_spore_id = b.sporeId;
    results.badge_explorer = b.explorerUrl;

    // The cell itself, read from a CKB node: a live Spore at the guest wallet's address.
    const node = await g.api<{ ckbAddress: string }>("GET", `/api/guest-nodes/${g.nodeId}`);
    const { ccc } = await import("@ckb-ccc/core");
    const { spore } = await import("@ckb-ccc/spore");
    const client = new ccc.ClientPublicTestnet({ url: process.env.CKB_RPC_URL ?? "https://testnet.ckbapp.dev/" });
    const found = await spore.findSpore(client, b.sporeId!);
    check(found, "the badge cell is live on testnet (found by its Spore id)");
    const owner = ccc.Address.fromScript(found!.cell.cellOutput.lock, client).toString();
    check(owner === node.ckbAddress, `the badge sits at the guest wallet's address (${owner.slice(0, 16)}...)`);
    const data = found!.sporeData;
    const content = JSON.parse(ccc.bytesTo(data.content, "utf8")) as { event: string };
    check(data.contentType === "application/json" && content.event === ev.slug && !!data.clusterId, `on-chain content names the event only (${ccc.bytesTo(data.content, "utf8")})`);
    const cluster = await spore.findCluster(client, data.clusterId!);
    check(cluster && cluster.clusterData.name.startsWith("Vowd attendance: Drill badge"), `in the event's cluster "${cluster?.clusterData.name}"`);
    const txInfo = await client.getTransaction(b.txHash!);
    check(txInfo?.status === "committed", "mint transaction committed");
    results.badge_capacity_ckb = Number(found!.cell.cellOutput.capacity) / 1e8;
    results.cluster_description = cluster!.clusterData.description;

    const logRes = (await (await fetch(`${BASE}/api/log/${ev.slug}`)).json()) as { badges?: { items: { sporeId: string }[]; collectionUrl: string | null } };
    check(logRes.badges?.items.some((i) => i.sporeId === b.sporeId), "the attendance log lists the badge");

    // Screens: the ticket (1280 and 375 px), the log's badge section, and the explorer page.
    const { chromium } = await import("@playwright/test");
    mkdirSync("test-results/badges", { recursive: true });
    const browser = await chromium.launch({ channel: "chrome", headless: true });
    const errors: string[] = [];
    try {
      for (const width of [1280, 375]) {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        page.on("console", (m) => m.type() === "error" && errors.push(`${width}: ${m.text().slice(0, 200)}`));
        page.on("pageerror", (e) => errors.push(`${width}: ${e.message}`));
        await page.goto(`${BASE}/t/${g.rsvpId}#s=${g.secret}`);
        await page.getByText("In your wallet").waitFor({ timeout: 60_000 });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        check(overflow <= 0, `ticket at ${width} px has no horizontal overflow`);
        const href = await page.getByRole("link", { name: "View on the CKB explorer" }).getAttribute("href");
        check(href === b.explorerUrl, "the ticket links the badge on the CKB explorer");
        await page.locator("#badge-title").scrollIntoViewIfNeeded();
        await page.screenshot({ path: `test-results/badges/ticket-${width}.png`, fullPage: true });
        await page.goto(`${BASE}/log/${ev.slug}#badges`);
        await page.getByText("Attendance badges").first().waitFor({ timeout: 60_000 });
        await page.screenshot({ path: `test-results/badges/log-${width}.png`, fullPage: true });
        await page.close();
      }
      const ex = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      let shown = false;
      for (let i = 0; i < 12 && !shown; i++) {
        await ex.goto(b.explorerUrl!);
        shown = await ex
          .getByText(/Vowd attendance: Drill badge/)
          .first()
          .waitFor({ timeout: 15_000 })
          .then(() => true)
          .catch(() => false);
        if (!shown) await sleep(10_000);
      }
      check(shown, "the explorer page shows the badge in the event's collection");
      await ex.screenshot({ path: "test-results/badges/explorer-badge.png" });
      await ex.close();
    } finally {
      await browser.close();
    }
    check(errors.length === 0, `no console errors on the ticket and log pages${errors.length ? `: ${errors.join(" | ")}` : ""}`);
  } finally {
    await g.close();
  }
}

/** A first-time guest's stablecoin wallet: the gift (CKB + stablecoin), then a stablecoin channel to the hub. */
async function stablecoinWallet(g: Guest, ev: { bondAsset?: string; guestChannelStablecoin?: string }): Promise<void> {
  const t0 = Date.now();
  const w = await g.openWallet();
  const node = await g.api<{ id: string }>("POST", "/api/guest-nodes", { rsvpId: g.rsvpId, nodePubkey: w.pubkey, ckbAddress: w.address });
  g.nodeId = node.id;
  let gift: { state: string; amount: string; txHash: string | null } | undefined;
  for (let i = 0; i < 90; i++) {
    const n = await g.api<{ state: string; giftShannons: string; stablecoinGift?: { state: string; amount: string; txHash: string | null } }>("GET", `/api/guest-nodes/${g.nodeId}`);
    gift = n.stablecoinGift;
    if (gift?.state === "committed" && (n.state === "funded" || n.state === "ready")) {
      check(BigInt(gift.amount) === BigInt(ev.guestChannelStablecoin ?? "0") && BigInt(n.giftShannons) === 200n * 100_000_000n, `${g.name}: gift of ${formatBond(gift.amount, ev.bondAsset as AssetId)} + 200 CKB committed after ${Math.round((Date.now() - t0) / 1000)} s (tx ${gift.txHash})`);
      break;
    }
    if (i === 89) throw new Error(`${g.name}: stablecoin gift did not confirm (${JSON.stringify(n)})`);
    await sleep(5000);
  }
  const hub = await hubMultiaddr();
  const udt = udtTypeScript(ASSETS[ev.bondAsset as AssetId]);
  await call(g.page, "open_channel", [{ pubkey: hub.pubkey, funding_amount: `0x${BigInt(ev.guestChannelStablecoin!).toString(16)}`, public: false, funding_udt_type_script: udt }]);
  await g.api("POST", `/api/guest-nodes/${g.nodeId}/channel`, { state: "opening" });
  type Ch = { channel_id: string; channel_outpoint: string; state: { state_name: string }; local_balance: string; funding_udt_type_script: { args: string } | null };
  let ready: Ch | undefined;
  for (let i = 0; i < 120 && !ready; i++) {
    await sleep(3000);
    const chans = (await call<{ channels: Ch[] }>(g.page, "list_channels", [{ pubkey: hub.pubkey }])).channels;
    ready = chans.find((c) => c.state.state_name === "ChannelReady" && c.funding_udt_type_script?.args === udt!.args);
  }
  if (!ready) throw new Error(`${g.name}: stablecoin channel not ready in 6 min`);
  await g.api("POST", `/api/guest-nodes/${g.nodeId}/channel`, { state: "ready", channelId: ready.channel_id, channelOutpoint: ready.channel_outpoint });
  results[`${g.name}_setup_s`] = Math.round((Date.now() - t0) / 1000);
  log(`${g.name}: ${ASSETS[ev.bondAsset as AssetId].symbol} channel ready (${formatBond(BigInt(ready.local_balance), ev.bondAsset as AssetId)}), setup ${Math.round((Date.now() - t0) / 1000)} s`);
}

/** The guest's stablecoin channel to the hub: local and held balances. */
async function stableBalance(g: Guest, asset: AssetId): Promise<{ local: bigint; offered: bigint }> {
  const hub = await hubMultiaddr();
  const udt = udtTypeScript(ASSETS[asset])!;
  const chans = (await call<{ channels: { local_balance: string; offered_tlc_balance: string; funding_udt_type_script: { args: string } | null }[] }>(g.page, "list_channels", [{ pubkey: hub.pubkey }])).channels;
  const c = chans.find((x) => x.funding_udt_type_script?.args === udt.args);
  return { local: BigInt(c?.local_balance ?? 0), offered: BigInt(c?.offered_tlc_balance ?? 0) };
}

async function stablecoinDrill(): Promise<void> {
  const cfg = (await (await fetch(`${BASE}/api/public-config`)).json()) as { stablecoin?: { id: AssetId; symbol: string; maxBond: number } };
  if (!cfg.stablecoin) throw new Error("the stack offers no stablecoin (set VOWD_STABLECOIN)");
  const asset = cfg.stablecoin.id;
  const host = new Host();
  await host.login(`drill-usd-host-${run}@example.org`);
  await host.req("POST", "/api/host/demo-node", {});
  const now = Date.now();
  const created = await createEvent(host, {
    title: `Drill stablecoin ${run}`,
    startsAt: now + 4 * MIN,
    endsAt: now + 12 * MIN,
    timezone: "UTC",
    kind: "in_person",
    place: "Drill room",
    capacity: 4,
    bondCkb: 5,
    bondAsset: asset,
    releaseCutoffAt: now + 3 * MIN,
    graceMinutes: 0,
  });
  const ev = (await (await fetch(`${BASE}/api/events/${created.slug}`)).json()) as { bondAsset?: string; bondShannons: string; guestChannelStablecoin?: string };
  check(ev.bondAsset === asset && BigInt(ev.bondShannons) === 5n * 100_000_000n, `event bond is ${formatBond(ev.bondShannons, ev.bondAsset as AssetId)}`);
  const recvBefore = await receiverStableBalance(asset);
  const a = new Guest("Guest A", `e2e-usd-a-${run}`);
  const b = new Guest("Guest B", `e2e-usd-b-${run}`);
  try {
    await Promise.all([a.rsvp(created.slug), b.rsvp(created.slug)]);
    await Promise.all([stablecoinWallet(a, ev), stablecoinWallet(b, ev)]);
    const [la, lb] = await Promise.all([a.lock(), b.lock()]);
    results.lock_ms = { a: la.ms, b: lb.ms };
    const heldA = await stableBalance(a, asset);
    check(heldA.offered === 5n * 100_000_000n, `guest A holds ${formatBond(heldA.offered, asset)} in its ${cfg.stablecoin.symbol} channel`);

    const link = await host.req<{ url: string }>("POST", `/api/host/events/${created.id}/door-links`, { label: "Door 1" });
    const token = link.url.split("/door/")[1]!;
    while (Date.now() < now + 4 * MIN + 3000) await sleep(2000);
    const tk = await a.api<{ ticketQr: string }>("GET", `/api/rsvps/${a.rsvpId}`);
    const t0 = Date.now();
    const scan = (await (await fetch(`${BASE}/api/door/${token}/scan`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ qr: tk.ticketQr }) })).json()) as { result: string; releaseStatus?: string };
    check(scan.result === "checked_in", `guest A checked in at the door (${scan.releaseStatus}) in ${Date.now() - t0} ms`);
    let st = "";
    for (let i = 0; i < 60 && st !== "Failed"; i++) {
      await sleep(250);
      st = await a.paymentStatus(la.paymentHash);
    }
    check(st === "Failed", `guest A's node shows the hold released ${Date.now() - t0} ms after the scan`);
    results.release_seen_ms = Date.now() - t0;
    const afterA = await stableBalance(a, asset);
    check(afterA.local === 20n * 100_000_000n && afterA.offered === 0n, `guest A's ${cfg.stablecoin.symbol} channel unchanged: ${formatBond(afterA.local, asset)} available, nothing held`);

    while (Date.now() < now + 12 * MIN + 5000) await sleep(5000);
    const t1 = Date.now();
    let stB = "";
    for (let i = 0; i < 180 && stB !== "Success"; i++) {
      await sleep(1000);
      stB = await b.paymentStatus(lb.paymentHash);
    }
    check(stB === "Success", `guest B's hold settled ${Math.round((Date.now() - t1) / 1000)} s after the end`);
    const afterB = await stableBalance(b, asset);
    check(afterB.local === 15n * 100_000_000n, `guest B's ${cfg.stablecoin.symbol} channel: ${formatBond(afterB.local, asset)} left`);
    const recvAfter = await receiverStableBalance(asset);
    check(recvAfter - recvBefore === 5n * 100_000_000n, `the receiving node got ${formatBond(recvAfter - recvBefore, asset)}`);
    const final = await b.api<{ status: string; hold: { state: string } | null }>("GET", `/api/rsvps/${b.rsvpId}`);
    check(final.hold?.state === "settled", `guest B's ticket reads ${final.status}`);
    const logRes = (await (await fetch(`${BASE}/api/log/${created.slug}`)).json()) as { verified: boolean; entries: { method: string; outcome: string }[] };
    const entries = logRes.entries.map((e) => `${e.method}:${e.outcome}`);
    check(logRes.verified && entries.includes("door_scan:released") && entries.includes("no_show:kept"), `attendance log verifies (${entries.join(", ")})`);
  } finally {
    await a.close();
    await b.close();
  }
}

/** What the hub's stablecoin channels to the receiving node have paid it (the hub's remote side). */
async function receiverStableBalance(asset: AssetId): Promise<bigint> {
  const hubPort = process.env.HUB_RPC_URL ? Number(new URL(process.env.HUB_RPC_URL).port) : 41011;
  const udt = udtTypeScript(ASSETS[asset])!;
  const { channels } = await rpc<{ channels: { remote_balance: string; funding_udt_type_script: { args: string } | null; is_acceptor?: boolean }[] }>(hubPort, "list_channels", [{}]);
  return channels.filter((c) => c.funding_udt_type_script?.args === udt.args && !c.is_acceptor).reduce((s, c) => s + BigInt(c.remote_balance), 0n);
}

async function main(): Promise<void> {
  loadEnv();
  const which = process.argv[2];
  if (which === "crash") await crash();
  else if (which === "offline") await offline();
  else if (which === "codes") await codes();
  else if (which === "quorum") await quorum();
  else if (which === "late") await late();
  else if (which === "destination") await destination();
  else if (which === "badge") await badge();
  else if (which === "approval") await approvalDrill(results);
  else if (which === "trusted") await trustedDrill(results);
  else if (which === "partial") await partialDrill(results);
  else if (which === "stablecoin") await stablecoinDrill();
  else throw new Error("usage: drills.ts crash|offline|codes|quorum|late|destination|badge|approval|trusted|partial|stablecoin");
  mkdirSync("test-results/e2e-testnet", { recursive: true });
  writeFileSync(`test-results/e2e-testnet/drill-${which}.json`, JSON.stringify({ ...results, passedAt: new Date().toISOString() }, null, 2));
  log(`DRILL ${which} PASS`);
}

main().catch((err: unknown) => {
  console.error("DRILL FAIL", err instanceof Error ? err.message : err);
  process.exit(1);
});
