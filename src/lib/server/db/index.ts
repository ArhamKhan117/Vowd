// SQLite access (better-sqlite3, WAL mode). The web app and the worker are separate processes
// sharing one database file; every state change is a guarded UPDATE inside a transaction.
import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { MIGRATIONS } from "./migrations";

export type DB = Database.Database;

const handles = new Map<string, DB>();

export function openDb(file: string): DB {
  const existing = handles.get(file);
  if (existing?.open) return existing;
  if (file !== ":memory:") mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new Database(file);
  // Wait for a lock before anything else, so two processes opening a new file at once (web and
  // worker on first start) queue for the switch to WAL instead of failing.
  db.pragma("busy_timeout = 5000");
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  migrate(db);
  if (file !== ":memory:") handles.set(file, db);
  return db;
}

export function migrate(db: DB): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)`);
  const applied = new Set(
    (db.prepare("SELECT id FROM schema_migrations").all() as { id: number }[]).map((r) => r.id),
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue;
    // A table rebuild needs foreign keys off, which SQLite only allows outside a transaction.
    if (m.rebuildsTables) db.pragma("foreign_keys = OFF");
    try {
      db.transaction(() => {
        // The web app and the worker both migrate at start; the second one waits for the write
        // lock and must then skip what the first one applied.
        if (db.prepare("SELECT 1 FROM schema_migrations WHERE id = ?").get(m.id)) return;
        db.exec(m.sql);
        m.run?.(db);
        if (m.rebuildsTables) {
          const broken = db.pragma("foreign_key_check") as unknown[];
          if (broken.length > 0) throw new Error(`migration ${m.id} would leave ${broken.length} broken foreign keys`);
        }
        db.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)").run(m.id, m.name, Date.now());
      }).immediate();
    } finally {
      if (m.rebuildsTables) db.pragma("foreign_keys = ON");
    }
  }
}

/** Runs `fn` in an IMMEDIATE transaction so concurrent writers serialise instead of failing mid-way. */
export function tx<T>(db: DB, fn: () => T): T {
  return db.transaction(fn).immediate();
}

export function closeAll(): void {
  for (const db of handles.values()) db.close();
  handles.clear();
}
