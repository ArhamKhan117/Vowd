// Testnet drills for the event rules that change the hold state machine (run through drills.ts):
//   approval  two guests request (bond locked), the host approves one and declines the other (its
//             node sees the payment fail back), the approved guest checks in (released); a third
//             request left unanswered is declined at the decision time and released.
//   trusted   a fresh wallet builds a clean record of 2 check-ins, then reserves with no hold and
//             checks in; a second waived guest no-shows and is refused the waiver afterwards.
//   partial   a 50% late share: on time releases both holds, late settles the share and releases
//             the rest, a no-show settles both; each verified on the guest's own node.
import { WAIVED_QR_HASH, waiverProofMessage } from "../../src/lib/shared/bond";
import { ticketTokenMessage } from "../../src/lib/shared/signing";
import { BASE, ORIGIN, Guest, Host, check, createEvent, log, sleep } from "./testnet-journey";

const MIN = 60_000;
const run = Date.now().toString(36);

type Results = Record<string, unknown>;

interface TicketView {
  status: string;
  state: string;
  ticketQr: string | null;
  hold: { state: string; paymentHash: string } | null;
  holdParts: { part: string; state: string; paymentHash: string; amountShannons: string }[];
  approval: { state: string; declinedBy: string | null } | null;
  bondWaived: boolean;
}

interface Plan {
  paymentHash: string;
  sendPayment: Record<string, unknown>;
  part?: string;
  partIndex?: number;
  partCount?: number;
}

const ticket = (g: Guest) => g.api<TicketView>("GET", `/api/rsvps/${g.rsvpId}`);

async function waitTicket(g: Guest, ok: (t: TicketView) => boolean, tries = 60, everyMs = 1000): Promise<TicketView> {
  let t = await ticket(g);
  for (let i = 0; i < tries && !ok(t); i++) {
    await sleep(everyMs);
    t = await ticket(g);
  }
  return t;
}

async function waitPayment(g: Guest, hash: string, want: string, tries = 120, everyMs = 500): Promise<{ status: string; ms: number }> {
  const t0 = Date.now();
  let st = "";
  for (let i = 0; i < tries && st !== want; i++) {
    st = await g.paymentStatus(hash).catch(() => "");
    if (st !== want) await sleep(everyMs);
  }
  return { status: st, ms: Date.now() - t0 };
}

/**
 * Locks every part of the bond the way the guest page does: one plan at a time (share then rest
 * for a partial-forfeit bond), each paid from the guest's own node and reported as sent. Returns
 * the payment hashes in order.
 */
async function lockBond(g: Guest, want: string): Promise<string[]> {
  const hashes: string[] = [];
  const t = await g.api<{ eventId: string }>("GET", `/api/rsvps/${g.rsvpId}`);
  g.eventId = t.eventId;
  for (let i = 0; i < 3; i++) {
    const res = await g.api<{ status: string; plan?: Plan }>("POST", `/api/rsvps/${g.rsvpId}/lock`);
    if (res.status !== "ready" || !res.plan) break;
    const plan = res.plan;
    await g.page.evaluate(([p]) => window.vowdSpike!.call("send_payment", [{ ...(p as Record<string, unknown>), dry_run: true }]), [plan.sendPayment] as const);
    await g.page.evaluate(([p]) => window.vowdSpike!.call("send_payment", [p]), [plan.sendPayment] as const);
    hashes.push(plan.paymentHash);
    // Each part is reported with its own hash signed; the ticket QR keeps the first (the share).
    const signature = await g.sign(ticketTokenMessage({ eventId: g.eventId, ticketId: g.ticketId, paymentHash: plan.paymentHash }));
    await g.api("POST", `/api/rsvps/${g.rsvpId}/lock-sent`, { paymentHash: plan.paymentHash, ticketSignature: signature });
    log(`${g.name}: paid ${plan.part ?? "whole"} ${(plan.partIndex ?? 0) + 1}/${plan.partCount ?? 1} ${plan.paymentHash.slice(0, 12)}`);
    if ((plan.partIndex ?? 0) + 1 >= (plan.partCount ?? 1)) break;
  }
  const after = await waitTicket(g, (x) => x.status === want, 60, 500);
  check(after.status === want, `${g.name}: bond locked, ticket reads ${after.status}`);
  return hashes;
}

async function doorScan(token: string, qr: string): Promise<{ result: string; releaseStatus?: string; holdKept?: boolean }> {
  const res = await fetch(`${BASE}/api/door/${token}/scan`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ qr }) });
  return (await res.json()) as { result: string; releaseStatus?: string; holdKept?: boolean };
}

async function logEntries(slug: string): Promise<{ verified: boolean; entries: string[] }> {
  const l = (await (await fetch(`${BASE}/api/log/${slug}`)).json()) as { verified: boolean; entries: { method: string; outcome: string }[] };
  return { verified: l.verified, entries: l.entries.map((e) => `${e.method}:${e.outcome}`) };
}

async function demoHost(label: string): Promise<Host> {
  const host = new Host();
  await host.login(`drill-${label}-host-${run}@example.org`);
  await host.req("POST", "/api/host/demo-node", {});
  return host;
}

async function doorToken(host: Host, eventId: string): Promise<string> {
  const link = await host.req<{ url: string }>("POST", `/api/host/events/${eventId}/door-links`, { label: "Door 1" });
  return link.url.split("/door/")[1]!;
}

// ---------- approval ----------

export async function approvalDrill(results: Results): Promise<void> {
  const host = await demoHost("approval");
  const now = Date.now();
  const ev = await createEvent(host, {
    title: `Drill approval ${run}`,
    startsAt: now + 30 * MIN,
    endsAt: now + 40 * MIN,
    timezone: "UTC",
    kind: "in_person",
    place: "Drill room",
    capacity: 2,
    bondCkb: 10,
    releaseCutoffAt: now + 20 * MIN,
    graceMinutes: 0,
    approvalRequired: true,
    approvalDecideAt: now + 25 * MIN,
  });
  // Reused wallets (one per role): the bonds here are always released, never kept.
  const a = new Guest("Guest A", "e2e-rules-a");
  const b = new Guest("Guest B", "e2e-rules-b");
  const c = new Guest("Guest C", "e2e-rules-c");
  try {
    for (const g of [a, b, c]) {
      const r = await g.rsvp(ev.slug);
      check(r.state === "requested", `${g.name}: RSVP is a request (${r.state})`);
    }
    await Promise.all([a.setupWallet(), b.setupWallet(), c.setupWallet()]);
    const [ha, hb, hc] = (await Promise.all([lockBond(a, "requested"), lockBond(b, "requested"), lockBond(c, "requested")])).map((h) => h[0]!) as [string, string, string];
    const pending = await ticket(a);
    check(pending.ticketQr === null && pending.approval?.state === "pending", "a pending request shows no QR code and waits for the host");

    const tApprove = Date.now();
    await host.req("POST", `/api/host/rsvps/${a.rsvpId}/approve`, {});
    const ta = await ticket(a);
    check(ta.status === "held" && !!ta.ticketQr, `host approved guest A: seat held, QR shown (${Date.now() - tApprove} ms)`);

    const tDecline = Date.now();
    await host.req("POST", `/api/host/rsvps/${b.rsvpId}/decline`, {});
    const sb = await waitPayment(b, hb, "Failed");
    check(sb.status === "Failed", `host declined guest B: B's node sees the payment Failed ${Date.now() - tDecline} ms after the decline`);
    results.declineReleaseMs = Date.now() - tDecline;
    const tb = await ticket(b);
    check(tb.status === "declined" && tb.hold?.state === "cancelled", `guest B's ticket reads declined, hold ${tb.hold?.state}`);

    // The host brings the decision time forward (it can move while still ahead); C stays unanswered.
    const decideAt = Date.now() + MIN;
    await host.req("PATCH", `/api/host/events/${ev.id}`, { approvalDecideAt: decideAt });
    log("waiting for the decision time; guest C's request stays unanswered");
    while (Date.now() < decideAt + 2000) await sleep(2000);
    const tc = await waitTicket(c, (x) => x.status === "declined", 60, 1000);
    check(tc.status === "declined" && tc.approval?.declinedBy === "expired", `guest C's unanswered request was declined at the decision time (${tc.status})`);
    const sc = await waitPayment(c, hc, "Failed");
    check(sc.status === "Failed", "guest C's node sees the payment Failed");

    const token = await doorToken(host, ev.id);
    const tScan = Date.now();
    const scan = await doorScan(token, ta.ticketQr!);
    check(scan.result === "checked_in", `approved guest A is checked in at the door (${scan.releaseStatus})`);
    const sa = await waitPayment(a, ha, "Failed");
    check(sa.status === "Failed", `guest A's node sees the hold released ${Date.now() - tScan} ms after the scan`);
    results.approvalScanReleaseMs = Date.now() - tScan;

    const l = await logEntries(ev.slug);
    check(
      l.verified && l.entries.includes("declined:released") && l.entries.includes("request_expired:released") && l.entries.includes("door_scan:released"),
      `attendance log verifies (${l.entries.join(", ")})`,
    );
  } finally {
    await a.close();
    await b.close();
    await c.close();
  }
}

// ---------- trusted ----------

interface Prior {
  rsvpId: string;
  keys: CryptoKeyPair;
}

/** RSVPs `g` to an event and, for a guest whose wallet is already open, links that wallet to it. */
async function rsvpWithWallet(g: Guest, slug: string): Promise<Prior> {
  const prior: Prior = { rsvpId: g.rsvpId, keys: g.keys };
  await g.rsvp(slug);
  const node = await g.api<{ nodePubkey: string; ckbAddress: string }>("GET", `/api/guest-nodes/${g.nodeId}`);
  await g.api("POST", "/api/guest-nodes", { rsvpId: g.rsvpId, nodePubkey: node.nodePubkey, ckbAddress: node.ckbAddress });
  return prior;
}

async function signWith(keys: CryptoKeyPair, message: string): Promise<string> {
  const sig = await globalThis.crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, Buffer.from(message));
  return Buffer.from(sig).toString("base64url");
}

/** What the guest page does for a trusted guest: prove the wallet's record with an earlier ticket key. */
async function claimWaiver(g: Guest, prior: Prior): Promise<TicketView> {
  const t = await g.api<{ eventId: string }>("GET", `/api/rsvps/${g.rsvpId}`);
  const signature = await signWith(prior.keys, waiverProofMessage({ rsvpId: g.rsvpId, priorRsvpId: prior.rsvpId }));
  const ticketSignature = await g.sign(ticketTokenMessage({ eventId: t.eventId, ticketId: g.ticketId, paymentHash: WAIVED_QR_HASH }));
  return g.api<TicketView>("POST", `/api/rsvps/${g.rsvpId}/waive-bond`, { proof: { rsvpId: prior.rsvpId, signature }, ticketSignature });
}

export async function trustedDrill(results: Results): Promise<void> {
  const host = await demoHost("trusted");
  // Fresh wallets each run: the record (and its loss) must start clean.
  const t = new Guest("Guest T", `e2e-rules-t-${run}`);
  const u = new Guest("Guest U", `e2e-rules-u-${run}`);
  try {
    // Two quick past events build a clean record of 2 check-ins on each wallet. The first RSVP
    // creates each wallet: its ticket key is the proof the waiver asks for later.
    const creators: Prior[] = [];
    for (let i = 1; i <= 2; i++) {
      const now = Date.now();
      const ev = await createEvent(host, {
        title: `Drill trusted record ${i} ${run}`,
        startsAt: now + 60 * MIN,
        endsAt: now + 90 * MIN,
        timezone: "UTC",
        kind: "in_person",
        place: "Drill room",
        capacity: 4,
        bondCkb: 10,
        releaseCutoffAt: now + 50 * MIN,
        graceMinutes: 30,
      });
      if (i === 1) {
        await Promise.all([t.rsvp(ev.slug), u.rsvp(ev.slug)]);
        await Promise.all([t.setupWallet(), u.setupWallet()]);
        creators.push({ rsvpId: t.rsvpId, keys: t.keys }, { rsvpId: u.rsvpId, keys: u.keys });
      } else {
        await rsvpWithWallet(t, ev.slug);
        await rsvpWithWallet(u, ev.slug);
      }
      await Promise.all([lockBond(t, "held"), lockBond(u, "held")]);
      const token = await doorToken(host, ev.id);
      for (const g of [t, u]) {
        const scan = await doorScan(token, (await ticket(g)).ticketQr!);
        check(scan.result === "checked_in", `${g.name}: checked in at record event ${i} (${scan.releaseStatus})`);
      }
    }
    const [priorT, priorU] = creators as [Prior, Prior];

    // The waived event: both reserve with no hold. T checks in, U does not come.
    const now = Date.now();
    const ev = await createEvent(host, {
      title: `Drill trusted ${run}`,
      startsAt: now + 2 * MIN,
      endsAt: now + 4 * MIN,
      timezone: "UTC",
      kind: "in_person",
      place: "Drill room",
      capacity: 4,
      bondCkb: 10,
      releaseCutoffAt: now + 1 * MIN,
      graceMinutes: 0,
      trustedWaiver: true,
      trustedMinCheckins: 2,
    });
    await rsvpWithWallet(t, ev.slug);
    await rsvpWithWallet(u, ev.slug);
    const wt = await claimWaiver(t, priorT);
    check(wt.state === "waived" && wt.bondWaived && wt.hold === null && !!wt.ticketQr, `Guest T reserves with no hold: ${wt.status}, QR shown`);
    const wu = await claimWaiver(u, priorU);
    check(wu.state === "waived" && wu.hold === null, `Guest U reserves with no hold: ${wu.status}`);
    const token = await doorToken(host, ev.id);
    const scan = await doorScan(token, wt.ticketQr!);
    check(scan.result === "checked_in" && scan.releaseStatus === "no_hold", `Guest T checks in with the waived QR (${scan.releaseStatus})`);

    log("waiting for end plus grace; guest U does not come");
    while (Date.now() < now + 4 * MIN + 2000) await sleep(2000);
    const tu = await waitTicket(u, (x) => x.status === "no_show", 90, 2000);
    check(tu.status === "no_show", `Guest U is logged as a no-show with nothing to settle (${tu.status})`);
    const l = await logEntries(ev.slug);
    check(l.verified && l.entries.includes("door_scan:released") && l.entries.includes("no_show:no_bond"), `attendance log verifies (${l.entries.join(", ")})`);

    // U has lost trusted status: the next event asks for the bond, which works as usual.
    const now2 = Date.now();
    const ev2 = await createEvent(host, {
      title: `Drill trusted after ${run}`,
      startsAt: now2 + 60 * MIN,
      endsAt: now2 + 90 * MIN,
      timezone: "UTC",
      kind: "in_person",
      place: "Drill room",
      capacity: 4,
      bondCkb: 10,
      releaseCutoffAt: now2 + 50 * MIN,
      graceMinutes: 30,
      trustedWaiver: true,
      trustedMinCheckins: 2,
    });
    await rsvpWithWallet(u, ev2.slug);
    let refused = "";
    try {
      await claimWaiver(u, priorU);
    } catch (err) {
      refused = err instanceof Error ? err.message : String(err);
    }
    check(/not_trusted/.test(refused), "Guest U is refused the waiver after the no-show");
    const [h] = await lockBond(u, "held");
    check(!!h, "Guest U holds the bond as usual instead");
    await u.api("POST", `/api/rsvps/${u.rsvpId}/release`, {});
    const st = await waitPayment(u, h!, "Failed");
    check(st.status === "Failed", "Guest U releases that seat for free (node sees Failed)");
    results.trusted = { waivedCheckin: scan.releaseStatus, noShow: tu.status };
  } finally {
    await t.close();
    await u.close();
  }
}

// ---------- partial ----------

export async function partialDrill(results: Results): Promise<void> {
  const host = await demoHost("partial");
  const now = Date.now();
  const ev = await createEvent(host, {
    title: `Drill partial ${run}`,
    startsAt: now + 4 * MIN,
    endsAt: now + 7 * MIN,
    timezone: "UTC",
    kind: "in_person",
    place: "Drill room",
    capacity: 4,
    bondCkb: 10,
    releaseCutoffAt: now + 3 * MIN,
    graceMinutes: 0,
    doorsCloseAt: now + 5 * MIN,
    lateSharePct: 50,
  });
  // Reused wallets: O comes on time, L comes late, N does not come.
  const o = new Guest("Guest O", "e2e-rules-a");
  const l = new Guest("Guest L", "e2e-rules-b");
  const n = new Guest("Guest N", "e2e-rules-c");
  try {
    for (const g of [o, l, n]) await g.rsvp(ev.slug);
    await Promise.all([o.setupWallet(), l.setupWallet(), n.setupWallet()]);
    const t0 = Date.now();
    const [ho, hl, hn] = await Promise.all([lockBond(o, "held"), lockBond(l, "held"), lockBond(n, "held")]);
    check(ho.length === 2 && hl.length === 2 && hn.length === 2, `each guest locked the bond as two holds (share then rest) in ${Date.now() - t0} ms`);
    const parts = (await ticket(o)).holdParts;
    check(parts.map((p) => `${p.part}:${p.amountShannons}`).join(" ") === "share:500000000 rest:500000000", `5 CKB share + 5 CKB rest = 10 CKB (${parts.map((p) => p.part).join(", ")})`);

    const token = await doorToken(host, ev.id);
    const so = await doorScan(token, (await ticket(o)).ticketQr!);
    check(so.result === "checked_in", `Guest O scanned before doors close: checked in (${so.releaseStatus})`);
    const [oShare, oRest] = await Promise.all([waitPayment(o, ho[0]!, "Failed"), waitPayment(o, ho[1]!, "Failed")]);
    check(oShare.status === "Failed" && oRest.status === "Failed", "Guest O's node shows both parts released");

    while (Date.now() < now + 5 * MIN + 3000) await sleep(2000);
    const sl = await doorScan(token, (await ticket(l)).ticketQr!);
    check(sl.result === "admitted_late", `Guest L scanned after doors close: admitted late (${sl.result})`);
    const lRest = await waitPayment(l, hl[1]!, "Failed");
    check(lRest.status === "Failed", `Guest L's rest is released at the door (${lRest.ms} ms)`);
    check((await l.paymentStatus(hl[0]!)) === "Inflight" || (await l.paymentStatus(hl[0]!)) === "Created", "Guest L's share is still held");

    log("waiting for end plus grace");
    while (Date.now() < now + 7 * MIN + 2000) await sleep(3000);
    const lShare = await waitPayment(l, hl[0]!, "Success", 240, 1000);
    check(lShare.status === "Success", "Guest L's share is kept (Success on L's node)");
    check((await l.paymentStatus(hl[1]!)) === "Failed", "Guest L's rest stays released (Failed on L's node)");
    const [nShare, nRest] = await Promise.all([waitPayment(n, hn[0]!, "Success", 240, 1000), waitPayment(n, hn[1]!, "Success", 240, 1000)]);
    check(nShare.status === "Success" && nRest.status === "Success", "Guest N (no-show): both parts kept (Success on N's node)");
    check((await o.paymentStatus(ho[0]!)) === "Failed" && (await o.paymentStatus(ho[1]!)) === "Failed", "Guest O: nothing kept");

    const tn = await ticket(n);
    const tl = await ticket(l);
    check(tn.status === "kept" && tl.status === "admitted_late", `tickets read: N ${tn.status}, L ${tl.status}`);
    const lg = await logEntries(ev.slug);
    check(
      lg.verified && lg.entries.includes("late_arrival:released") && lg.entries.includes("late_arrival:kept") && lg.entries.filter((e) => e === "no_show:kept").length === 2,
      `attendance log verifies (${lg.entries.join(", ")})`,
    );
    results.partial = { lateRestReleaseMs: lRest.ms };
  } finally {
    await o.close();
    await l.close();
    await n.close();
  }
}
