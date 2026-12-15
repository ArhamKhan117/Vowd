// Migrations 6-11 on a database that already has rows from migrations 1-5 (the shapes the live VM
// has): every row of every table survives with its values, foreign keys hold, the new defaults
// are right, and migration 11 records the receiving node of every live hold.
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { migrate } from "@/lib/server/db";
import { MIGRATIONS } from "@/lib/server/db/migrations";

function upTo5(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec("CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
  for (const m of [...MIGRATIONS].filter((m) => m.id <= 5).sort((a, b) => a.id - b.id)) {
    if (m.rebuildsTables) db.pragma("foreign_keys = OFF");
    db.transaction(() => {
      db.exec(m.sql);
      m.run?.(db);
      db.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, 0)").run(m.id, m.name);
    })();
    if (m.rebuildsTables) db.pragma("foreign_keys = ON");
  }
  return db;
}

function seed(db: Database.Database): void {
  db.exec(`
    INSERT INTO hosts (id, email, name, mode, node_rpc_url, node_pubkey, node_token_enc, created_at) VALUES ('h1', 'h1@example.org', 'H', 'host_node', 'http://10.0.0.3:41021', '03aa', 'sealed-token', 1);
    INSERT INTO host_sessions (token_hash, host_id, csrf_token, expires_at, created_at) VALUES ('s1', 'h1', 'c', 9, 1);
    INSERT INTO events (id, host_id, slug, title, starts_at, ends_at, kind, capacity, bond_shannons, release_cutoff_at, status, quorum_min, quorum_decide_at, doors_close_at, series_id, created_at, updated_at)
      VALUES ('e1', 'h1', 'e-1', 'E', 100, 200, 'in_person', 5, '10000000000', 50, 'published', 2, 60, 130, 'ser', 1, 1);
    INSERT INTO events (id, host_id, slug, title, starts_at, ends_at, kind, capacity, bond_shannons, release_cutoff_at, status, created_at, updated_at)
      VALUES ('e2', 'h1', 'e-2', 'E2', 100, 200, 'online', 5, '100', 50, 'completed', 1, 1);
    INSERT INTO guests (id, email, name, created_at) VALUES ('g1', 'g1@example.org', 'Ada', 1), ('g2', 'g2@example.org', 'Bo', 1), ('g3', 'g3@example.org', 'Cy', 1);
    INSERT INTO guest_nodes (id, guest_id, node_pubkey, ckb_address, state, device_id, created_at, updated_at) VALUES ('n1', 'g1', '02bb', 'ckt1x', 'ready', 'dev', 1, 1);
    INSERT INTO treasury_transfers (id, guest_node_id, amount_shannons, state, created_at, updated_at) VALUES ('t1', 'n1', '60000000000', 'committed', 1, 1);
    INSERT INTO rsvps (id, event_id, guest_id, ticket_id, secret_hash, ticket_pubkey, guest_node_id, state, device_id, public_first_name, late_release, released_at, created_at, updated_at)
      VALUES ('r1', 'e1', 'g1', 'T1', 's1', 'k1', 'n1', 'held', 'dev', 'Ada', 0, NULL, 1, 2),
             ('r2', 'e1', 'g2', 'T2', 's2', 'k2', NULL, 'admitted_late', '', NULL, 0, NULL, 1, 2),
             ('r3', 'e2', 'g3', 'T3', 's3', 'k3', NULL, 'released', '', NULL, 1, 77, 1, 2),
             ('r4', 'e2', 'g1', 'T4', 's4', 'k4', 'n1', 'checked_in', 'dev', NULL, 0, NULL, 1, 2);
    INSERT INTO holds (id, rsvp_id, attempt, payment_hash, preimage_enc, amount_shannons, receiver, final_expiry_delta_ms, tlc_expiry_limit_ms, invoice_expiry_s, state, expected_tlc_expiry, tlc_expiry_observed, created_at, updated_at)
      VALUES ('hd1', 'r1', 1, '0x01', 'x', '10000000000', 'host', 1, 1, 1, 'held', 1, 1, 1, 1),
             ('hd2', 'r2', 1, '0x02', 'x', '10000000000', 'host', 1, 1, 1, 'held', 1, 0, 1, 1),
             ('hd3', 'r3', 2, '0x03', 'x', '100', 'hub', 1, 1, 1, 'settled', 1, 1, 1, 1),
             ('hd4', 'r4', 1, '0x04', 'x', '100', 'host', 1, 1, 1, 'cancelled', 1, 1, 1, 1);
    INSERT INTO checkins (id, rsvp_id, method, at, payload) VALUES ('c4', 'r4', 'door_scan', 150, 'p');
    INSERT INTO late_admits (id, rsvp_id, method, at) VALUES ('l2', 'r2', 'name', 140);
    INSERT INTO receipts (id, event_id, rsvp_id, seq, outcome, body, signature, prev_hash, created_at) VALUES ('rc1', 'e2', 'r4', 1, 'released', '{}', 'sig', 'h', 1);
    INSERT INTO code_nonces (nonce, rsvp_id, purpose, expires_at) VALUES ('cn', 'r1', 'online', 9);
    INSERT INTO keysends (id, target_pubkey, amount_shannons, purpose, source_hold_id, state, created_at, updated_at) VALUES ('ks', '03aa', '100', 'forfeit', 'hd3', 'succeeded', 1, 1);
    INSERT INTO luma_connections (host_id, api_key_enc, key_id, masked_key, calendar_id, calendar_name, status, created_at, updated_at) VALUES ('h1', 'k', 'apik', 'm', 'cal', 'Cal', 'active', 1, 1);
    INSERT INTO luma_event_links (event_id, host_id, luma_event_id, luma_event_name, created_at, updated_at) VALUES ('e1', 'h1', 'evt', 'L', 1, 1);
    INSERT INTO luma_guests (event_id, email, approval_status) VALUES ('e1', 'g1@example.org', 'approved');
    INSERT INTO audit_log (at, actor, entity, entity_id, action, detail) VALUES (1, 'system', 'guest_node', 'n1', 'registered', '{"rsvp":"r1"}');
  `);
}

function snapshot(db: Database.Database): Record<string, Record<string, unknown>[]> {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations'").all() as { name: string }[]).map((t) => t.name);
  return Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all() as Record<string, unknown>[]]));
}

describe("migrations 6-11 over a 1-5 database with rows", () => {
  it("keep every row and value, every index and trigger, and leave foreign keys intact", () => {
    const db = upTo5();
    seed(db);
    const before = snapshot(db);
    const idxBefore = (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('index','trigger') AND sql IS NOT NULL ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    migrate(db);
    const after = snapshot(db);
    for (const [table, rows] of Object.entries(before)) {
      expect(after[table], table).toBeDefined();
      expect(after[table]!.length, table).toBe(rows.length);
      rows.forEach((row, i) => {
        const now = after[table]![i]!;
        for (const [k, v] of Object.entries(row)) expect(now[k], `${table}.${k}`).toEqual(v);
      });
    }
    const idxAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('index','trigger') AND sql IS NOT NULL").all() as { name: string }[]).map((r) => r.name);
    for (const n of idxBefore) expect(idxAfter).toContain(n);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    // New columns take the old behaviour.
    expect(db.prepare("SELECT part, destination_id FROM holds ORDER BY id").all()).toEqual(Array(4).fill({ part: "whole", destination_id: null }));
    expect(db.prepare("SELECT bond_asset, offer_badges, invite_code, destination_id, approval_required, trusted_waiver, late_share_pct FROM events WHERE id = 'e1'").get()).toEqual({
      bond_asset: "ckb", offer_badges: 1, invite_code: null, destination_id: null, approval_required: 0, trusted_waiver: 0, late_share_pct: null,
    });
    expect(db.prepare("SELECT udt_asset, udt_amount FROM treasury_transfers").get()).toEqual({ udt_asset: null, udt_amount: null });
    // FKs into the rebuilt rsvps table still bite.
    expect(() => db.prepare("INSERT INTO checkins (id, rsvp_id, method, at) VALUES ('cx', 'nope', 'name', 1)").run()).toThrow(/FOREIGN KEY/);
    expect(() => db.prepare("DELETE FROM rsvps WHERE id = 'r1'").run()).toThrow(/FOREIGN KEY/);
    // The trigger from migration 4 still clears a name on release.
    db.prepare("UPDATE rsvps SET state = 'released' WHERE id = 'r1'").run();
    expect(db.prepare("SELECT public_first_name FROM rsvps WHERE id = 'r1'").get()).toEqual({ public_first_name: null });
    // Migration 11: live holds record the node they resolve on today; finished ones are left alone.
    expect(db.prepare("SELECT id, node_rpc_url, node_pubkey, node_token_enc FROM holds ORDER BY id").all()).toEqual([
      { id: "hd1", node_rpc_url: "http://10.0.0.3:41021", node_pubkey: "03aa", node_token_enc: "sealed-token" },
      { id: "hd2", node_rpc_url: "http://10.0.0.3:41021", node_pubkey: "03aa", node_token_enc: "sealed-token" },
      { id: "hd3", node_rpc_url: null, node_pubkey: null, node_token_enc: null },
      { id: "hd4", node_rpc_url: null, node_pubkey: null, node_token_enc: null },
    ]);
    expect(db.prepare("SELECT raw_tx FROM treasury_transfers").get()).toEqual({ raw_tx: null });
    // Every migration recorded exactly once.
    expect((db.prepare("SELECT GROUP_CONCAT(id) AS ids FROM (SELECT id FROM schema_migrations ORDER BY id)").get() as { ids: string }).ids).toBe("1,2,3,4,5,6,7,8,9,10,11,12");
  });
});

describe("migration 11: a live hold on a destination records the destination's node", () => {
  it("takes URL, pubkey and token from the destination, not the host", () => {
    const db = upTo5();
    seed(db);
    // Up to migration 10, then a destination hold.
    const ten = MIGRATIONS.filter((m) => m.id > 5 && m.id <= 10);
    for (const m of ten) {
      if (m.rebuildsTables) db.pragma("foreign_keys = OFF");
      db.transaction(() => {
        db.exec(m.sql);
        m.run?.(db);
        db.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, 0)").run(m.id, m.name);
      })();
      if (m.rebuildsTables) db.pragma("foreign_keys = ON");
    }
    db.exec(`
      INSERT INTO host_destinations (id, host_id, label, node_rpc_url, node_pubkey, node_token_enc, created_at) VALUES ('d1', 'h1', 'Charity', 'https://charity.example.org', '03bb', 'dest-token', 1);
      UPDATE holds SET destination_id = 'd1' WHERE id = 'hd2';
    `);
    migrate(db);
    expect(db.prepare("SELECT node_rpc_url, node_pubkey, node_token_enc FROM holds WHERE id = 'hd2'").get()).toEqual({
      node_rpc_url: "https://charity.example.org",
      node_pubkey: "03bb",
      node_token_enc: "dest-token",
    });
  });
});
