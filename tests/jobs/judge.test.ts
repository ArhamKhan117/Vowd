import { describe, expect, it } from "vitest";
import { runJudgeEvent } from "@/lib/server/jobs/judge";
import type { EventRow } from "@/lib/server/db/rows";
import { ensureDemoHost } from "@/lib/server/services/judge";
import { HOUR, makeTestEnv, seedEvent, seedRsvp } from "../helpers/ctx";
import { makeHookedEnv } from "../helpers/hooked";

function judge(env: ReturnType<typeof makeTestEnv>): EventRow {
  return env.ctx.db.prepare("SELECT * FROM events WHERE slug = 'judge-demo'").get() as EventRow;
}

describe("judge event job", () => {
  it("creates the standing judge event, open now, self-serve and never kept", async () => {
    const env = makeTestEnv();
    const r = await runJudgeEvent(env.ctx);
    expect(r.errors).toBe(0);
    const ev = judge(env);
    expect(ev.status).toBe("published");
    expect(ev.hold_profile).toBe("judge_sandbox");
    expect(ev.kind).toBe("in_person");
    expect(ev.call_link).toBe("");
    expect(ev.starts_at).toBeLessThanOrEqual(env.clock.now());
    expect(ev.ends_at - env.clock.now()).toBeGreaterThan(20 * HOUR);
    expect(ev.release_cutoff_at).toBeGreaterThan(env.clock.now());
  });

  it("rolls the window forward before it ends, and leaves it alone otherwise", async () => {
    const env = makeTestEnv();
    await runJudgeEvent(env.ctx);
    const first = judge(env);
    env.clock.advance(2 * HOUR);
    await runJudgeEvent(env.ctx);
    expect(judge(env).ends_at).toBe(first.ends_at);
    env.clock.advance(first.ends_at - env.clock.now() - 3 * HOUR);
    const rolled = await runJudgeEvent(env.ctx);
    expect(rolled.changed).toBe(1);
    expect(judge(env).ends_at - env.clock.now()).toBeGreaterThan(20 * HOUR);
  });
});

describe("demo host node changes", () => {
  function liveHold(env: ReturnType<typeof makeTestEnv>, hostId: string, state = "held"): string {
    const host = env.ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(hostId) as Parameters<typeof seedEvent>[1];
    const ev = seedEvent(env, host);
    const r = seedRsvp(env, ev, { state: "held" });
    const id = `h-${r.id}`;
    env.ctx.db
      .prepare(
        `INSERT INTO holds (id, rsvp_id, payment_hash, preimage_enc, amount_shannons, receiver, final_expiry_delta_ms, tlc_expiry_limit_ms,
           invoice_expiry_s, state, expected_tlc_expiry, created_at, updated_at)
         VALUES (?, ?, ?, 'sealed', '10000000000', 'host', 0, 0, 0, ?, 0, ?, ?)`,
      )
      .run(id, r.id, `0x${r.id.padEnd(64, "0")}`, state, env.clock.now(), env.clock.now());
    return id;
  }

  it("keeps the old node while a hold is live on it, then moves once none is", async () => {
    const env = makeTestEnv();
    const demo = await ensureDemoHost(env.ctx);
    const configured = demo.node_rpc_url;
    env.ctx.db.prepare("UPDATE hosts SET node_rpc_url = ? WHERE id = ?").run("http://old-node.internal:41021", demo.id);
    const hold = liveHold(env, demo.id);

    await ensureDemoHost(env.ctx);
    expect((env.ctx.db.prepare("SELECT node_rpc_url FROM hosts WHERE id = ?").get(demo.id) as { node_rpc_url: string }).node_rpc_url).toBe("http://old-node.internal:41021");

    env.ctx.db.prepare("UPDATE holds SET state = 'cancelled' WHERE id = ?").run(hold);
    await ensureDemoHost(env.ctx);
    expect((env.ctx.db.prepare("SELECT node_rpc_url FROM hosts WHERE id = ?").get(demo.id) as { node_rpc_url: string }).node_rpc_url).toBe(configured);
  });

  it("review 2: address and identity move together, never the new address with the old node's pubkey", async () => {
    // Two real simulated nodes, picked by URL: the demo host sits on host2, the configured node is host.
    const env = makeHookedEnv({ env: { SIM_FIBER_URL: "http://sim" } });
    const demo = await ensureDemoHost(env.ctx);
    expect(demo).toMatchObject({ node_rpc_url: "http://sim/host", node_pubkey: env.hostNodePubkey });
    const oldPubkey = env.sim.addReceiver("host2");
    env.ctx.db.prepare("UPDATE hosts SET node_rpc_url = 'http://sim/host2', node_pubkey = ? WHERE id = ?").run(oldPubkey, demo.id);
    const hold = liveHold(env, demo.id);
    const node = () => env.ctx.db.prepare("SELECT node_rpc_url, node_pubkey FROM hosts WHERE id = ?").get(demo.id);

    await ensureDemoHost(env.ctx);
    expect(node()).toEqual({ node_rpc_url: "http://sim/host2", node_pubkey: oldPubkey });

    env.ctx.db.prepare("UPDATE holds SET state = 'cancelled' WHERE id = ?").run(hold);
    // While the new node is being read, a lock sees the old address with the old identity.
    let during: unknown = null;
    env.onHub("list_channels", () => {
      during = node();
    });
    await ensureDemoHost(env.ctx);
    expect(during).toEqual({ node_rpc_url: "http://sim/host2", node_pubkey: oldPubkey });
    expect(node()).toEqual({ node_rpc_url: "http://sim/host", node_pubkey: env.hostNodePubkey });
  });
});
