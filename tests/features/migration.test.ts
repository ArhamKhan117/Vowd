// Migration 4 rebuilds rsvps to allow 'admitted_late'. It must keep every row, column, index and
// foreign key, and work on a database that already applied a later migration.
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { migrate } from "@/lib/server/db";
import { MIGRATIONS } from "@/lib/server/db/migrations";

function applyExcept(db: Database.Database, skip: number): void {
  db.exec("CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
  for (const m of MIGRATIONS) {
    if (m.id === skip) continue;
    db.exec(m.sql);
    m.run?.(db);
    db.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, 0)").run(m.id, m.name);
  }
}

describe("migration 4", () => {
  it("rebuilds rsvps in place on a database that already has later migrations", () => {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    applyExcept(db, 4);
    db.exec(`
      INSERT INTO hosts (id, email, created_at) VALUES ('h', 'h@example.org', 0);
      INSERT INTO events (id, host_id, slug, title, starts_at, ends_at, kind, capacity, bond_shannons, release_cutoff_at, created_at, updated_at)
        VALUES ('e', 'h', 'e', 'E', 1, 2, 'online', 5, '1', 1, 0, 0);
      INSERT INTO guests (id, email, name, created_at) VALUES ('g', 'g@example.org', 'Ada', 0);
      INSERT INTO rsvps (id, event_id, guest_id, ticket_id, secret_hash, ticket_pubkey, state, device_id, created_at, updated_at)
        VALUES ('r', 'e', 'g', 'T1', 's', 'k', 'held', 'dev', 0, 0);
      INSERT INTO holds (id, rsvp_id, payment_hash, preimage_enc, amount_shannons, receiver, final_expiry_delta_ms, tlc_expiry_limit_ms,
        invoice_expiry_s, state, expected_tlc_expiry, created_at, updated_at)
        VALUES ('hd', 'r', '0x1', 'x', '1', 'host', 1, 1, 1, 'held', 1, 0, 0);
    `);
    expect(() => db.prepare("UPDATE rsvps SET state = 'admitted_late' WHERE id = 'r'").run()).toThrow(/CHECK/);

    migrate(db);

    expect(db.prepare("SELECT id FROM schema_migrations ORDER BY id").all()).toEqual(MIGRATIONS.map((m) => m.id).sort((a, b) => a - b).map((id) => ({ id })));
    expect(db.prepare("SELECT id, ticket_id, state, device_id, public_first_name FROM rsvps").all()).toEqual([
      { id: "r", ticket_id: "T1", state: "held", device_id: "dev", public_first_name: null },
    ]);
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'rsvps' AND sql IS NOT NULL").all() as { name: string }[]).map((r) => r.name);
    expect(indexes.sort()).toEqual(["rsvps_event_state", "rsvps_guest_node", "rsvps_secret_hash"]);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    // The holds table still points at rsvps, and the widened CHECK accepts the new state.
    expect(() => db.prepare("INSERT INTO holds (id, rsvp_id, payment_hash, preimage_enc, amount_shannons, receiver, final_expiry_delta_ms, tlc_expiry_limit_ms, invoice_expiry_s, state, expected_tlc_expiry, created_at, updated_at) VALUES ('h2', 'nope', '0x2', 'x', '1', 'host', 1, 1, 1, 'held', 1, 0, 0)").run()).toThrow(/FOREIGN KEY/);
    db.prepare("UPDATE rsvps SET state = 'admitted_late' WHERE id = 'r'").run();
    expect(() => db.prepare("UPDATE rsvps SET state = 'bogus' WHERE id = 'r'").run()).toThrow(/CHECK/);
    // Running it again is a no-op.
    migrate(db);
    expect((db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get() as { n: number }).n).toBe(MIGRATIONS.length);
  });
});
