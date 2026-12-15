// Migration 6 adds the approval, trusted-guest and partial-forfeit columns and widens the
// rsvps.state CHECK with 'requested', 'declined', 'waived' and 'no_show' by rebuilding the table.
// It must keep every row, column, index and trigger, and work whatever later migrations applied.
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { migrate } from "@/lib/server/db";
import { MIGRATIONS } from "@/lib/server/db/migrations";

describe("migration 6", () => {
  it("rebuilds rsvps in place, keeps rows and triggers, and accepts the new states", () => {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    db.exec("CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
    for (const m of MIGRATIONS) {
      if (m.id === 6) continue;
      db.exec(m.sql);
      m.run?.(db);
      db.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, 0)").run(m.id, m.name);
    }
    db.exec(`
      INSERT INTO hosts (id, email, created_at) VALUES ('h', 'h@example.org', 0);
      INSERT INTO events (id, host_id, slug, title, starts_at, ends_at, kind, capacity, bond_shannons, release_cutoff_at, created_at, updated_at)
        VALUES ('e', 'h', 'e', 'E', 1, 2, 'online', 5, '1', 1, 0, 0);
      INSERT INTO guests (id, email, name, created_at) VALUES ('g', 'g@example.org', 'Ada', 0);
      INSERT INTO rsvps (id, event_id, guest_id, ticket_id, secret_hash, ticket_pubkey, state, device_id, public_first_name, created_at, updated_at)
        VALUES ('r', 'e', 'g', 'T1', 's', 'k', 'held', 'dev', 'Ada', 0, 0);
      INSERT INTO holds (id, rsvp_id, payment_hash, preimage_enc, amount_shannons, receiver, final_expiry_delta_ms, tlc_expiry_limit_ms,
        invoice_expiry_s, state, expected_tlc_expiry, created_at, updated_at)
        VALUES ('hd', 'r', '0x1', 'x', '1', 'host', 1, 1, 1, 'held', 1, 0, 0);
    `);
    expect(() => db.prepare("UPDATE rsvps SET state = 'requested' WHERE id = 'r'").run()).toThrow(/CHECK/);

    migrate(db);

    expect(db.prepare("SELECT id, state, device_id, public_first_name, needs_approval, bond_waived FROM rsvps").all()).toEqual([
      { id: "r", state: "held", device_id: "dev", public_first_name: "Ada", needs_approval: 0, bond_waived: 0 },
    ]);
    expect(db.prepare("SELECT part FROM holds").all()).toEqual([{ part: "whole" }]);
    expect(db.prepare("SELECT approval_required, trusted_waiver, trusted_min_checkins, late_share_pct FROM events").get()).toEqual({
      approval_required: 0,
      trusted_waiver: 0,
      trusted_min_checkins: 2,
      late_share_pct: null,
    });
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    for (const s of ["requested", "waived", "no_show", "admitted_late"]) db.prepare("UPDATE rsvps SET state = ? WHERE id = 'r'").run(s);
    expect(() => db.prepare("UPDATE holds SET part = 'half' WHERE id = 'hd'").run()).toThrow(/CHECK/);
    // The first name stops being public when a request is declined.
    db.prepare("UPDATE rsvps SET public_first_name = 'Ada', state = 'requested' WHERE id = 'r'").run();
    db.prepare("UPDATE rsvps SET state = 'declined' WHERE id = 'r'").run();
    expect(db.prepare("SELECT public_first_name FROM rsvps").get()).toEqual({ public_first_name: null });
    migrate(db);
    expect((db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get() as { n: number }).n).toBe(MIGRATIONS.length);
  });
});
