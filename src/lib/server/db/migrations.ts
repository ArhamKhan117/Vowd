// Schema migrations, embedded as strings so they ship inside the Next.js server bundle.
// Append new migrations; never edit one that has shipped.

import type Database from "better-sqlite3";

export interface Migration {
  id: number;
  name: string;
  sql: string;
  /** Runs after `sql` in the same transaction, for changes plain SQL cannot express. */
  run?: (db: Database.Database) => void;
  /**
   * Rebuilds a table other tables reference: foreign keys are switched off around this migration
   * (SQLite allows that only outside a transaction) and checked before it commits.
   */
  rebuildsTables?: boolean;
}

/**
 * Adds 'admitted_late' to the rsvps.state CHECK. SQLite cannot alter a CHECK, so the table is
 * rebuilt from its own stored definition: every column (including ones later migrations added),
 * every row, index and trigger is carried over.
 */
function widenRsvpStates(db: Database.Database): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'rsvps'").get() as { sql: string };
  if (table.sql.includes("'admitted_late'")) return;
  const check = /CHECK \(state IN \(([^)]*)\)\)/;
  if (!check.test(table.sql)) throw new Error("migration 4: rsvps.state CHECK not found");
  const created = table.sql
    .replace(check, (_m, list: string) => `CHECK (state IN (${list}, 'admitted_late'))`)
    .replace(/^CREATE TABLE\s+("?)rsvps\1/, "CREATE TABLE rsvps_v4");
  if (!created.startsWith("CREATE TABLE rsvps_v4")) throw new Error("migration 4: unexpected rsvps definition");
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'rsvps' AND sql IS NOT NULL").all() as { sql: string }[];
  const triggers = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'rsvps'").all() as { sql: string }[];
  const cols = (db.pragma("table_info(rsvps)") as { name: string }[]).map((c) => `"${c.name}"`).join(", ");
  db.exec(created);
  db.exec(`INSERT INTO rsvps_v4 (${cols}) SELECT ${cols} FROM rsvps`);
  db.exec("DROP TABLE rsvps");
  db.exec("ALTER TABLE rsvps_v4 RENAME TO rsvps");
  for (const i of indexes) db.exec(i.sql);
  for (const t of triggers) db.exec(t.sql);
}

export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: "init",
    sql: `
-- Vowd schema v1. All times are integer milliseconds since the Unix epoch (UTC).
-- Amounts are shannons stored as decimal TEXT (they can exceed 2^53).

CREATE TABLE hosts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  mode TEXT CHECK (mode IN ('host_node', 'fallback')),
  node_rpc_url TEXT,
  node_pubkey TEXT,
  node_token_enc TEXT,            -- AES-256-GCM sealed invoice-only Biscuit token
  hub_channel_id TEXT,
  hub_channel_outpoint TEXT,
  live_hold_cap INTEGER NOT NULL DEFAULT 100,
  is_demo_node INTEGER NOT NULL DEFAULT 0, -- the host node runs on Vowd's server (labelled in the UI)
  created_at INTEGER NOT NULL
);

CREATE TABLE magic_links (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  host_id TEXT REFERENCES hosts(id),
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE host_sessions (
  token_hash TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES hosts(id),
  csrf_token TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES hosts(id),
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  kind TEXT NOT NULL CHECK (kind IN ('in_person', 'online')),
  place TEXT NOT NULL DEFAULT '',
  call_link TEXT NOT NULL DEFAULT '',
  capacity INTEGER NOT NULL CHECK (capacity > 0),
  bond_shannons TEXT NOT NULL,
  usd_label TEXT NOT NULL DEFAULT '',
  cost_basis TEXT NOT NULL DEFAULT '',
  release_cutoff_at INTEGER NOT NULL,
  grace_minutes INTEGER NOT NULL DEFAULT 60,
  luma_url TEXT NOT NULL DEFAULT '',
  forfeit_destination TEXT NOT NULL DEFAULT 'host' CHECK (forfeit_destination IN ('host', 'charity')),
  hold_profile TEXT NOT NULL DEFAULT 'standard' CHECK (hold_profile IN ('standard', 'expiry_demo', 'judge_sandbox')),
  receiver TEXT NOT NULL DEFAULT 'host' CHECK (receiver IN ('host', 'hub')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'cancelled', 'completed')),
  commitment_question TEXT NOT NULL DEFAULT 'If your plans change, will you release your seat?',
  host_confirmed_at INTEGER,
  code_secret_enc TEXT,           -- sealed secret for the rotating online code
  venue_code_enc TEXT,            -- sealed venue self check-in code
  settled_at INTEGER,             -- when the no-show settlement pass ran
  no_checkin_alerted_at INTEGER,
  version INTEGER NOT NULL DEFAULT 0, -- bumped on every change; SSE streams watch it
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX events_host ON events(host_id);
CREATE INDEX events_status_end ON events(status, ends_at);

CREATE TABLE guests (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE guest_nodes (
  id TEXT PRIMARY KEY,
  guest_id TEXT REFERENCES guests(id),
  node_pubkey TEXT NOT NULL UNIQUE,
  ckb_address TEXT NOT NULL,
  channel_id TEXT,
  channel_outpoint TEXT,
  state TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'funding', 'funded', 'channel_opening', 'ready', 'closed', 'failed')),
  funding_tx_hash TEXT,
  funded_at INTEGER,
  ready_at INTEGER,
  device_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE rsvps (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  guest_id TEXT NOT NULL REFERENCES guests(id),
  ticket_id TEXT NOT NULL UNIQUE,          -- public, short
  secret_hash TEXT NOT NULL,               -- SHA-256 of the RSVP secret held by the guest's browser
  ticket_pubkey TEXT NOT NULL,             -- guest's WebCrypto ECDSA P-256 public key (SPKI, base64url)
  guest_node_id TEXT REFERENCES guest_nodes(id),
  state TEXT NOT NULL CHECK (state IN ('waitlisted', 'offered', 'reserved', 'locking', 'held', 'released', 'checked_in', 'kept', 'returned', 'cancelled')),
  commitment_answered_at INTEGER,
  seat_lease_expires_at INTEGER,
  waitlist_position INTEGER,
  offer_expires_at INTEGER,
  late_release INTEGER NOT NULL DEFAULT 0,
  released_at INTEGER,
  ticket_token TEXT,                       -- QR payload: guest-signed at lock time
  version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (event_id, guest_id)
);
CREATE INDEX rsvps_event_state ON rsvps(event_id, state);

CREATE TABLE holds (
  id TEXT PRIMARY KEY,
  rsvp_id TEXT NOT NULL REFERENCES rsvps(id),
  attempt INTEGER NOT NULL DEFAULT 1,
  payment_hash TEXT NOT NULL UNIQUE,
  preimage_enc TEXT NOT NULL,              -- sealed; never logged, never sent to a browser
  invoice TEXT,
  amount_shannons TEXT NOT NULL,
  receiver TEXT NOT NULL CHECK (receiver IN ('host', 'hub')),
  final_expiry_delta_ms INTEGER NOT NULL,
  tlc_expiry_limit_ms INTEGER NOT NULL,
  invoice_expiry_s INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('invoice_pending', 'invoice_open', 'held', 'cancel_requested', 'cancelled', 'settle_requested', 'settled', 'failed', 'unknown')),
  cancel_reason TEXT,
  invoice_status TEXT,                     -- last get_invoice status
  invoice_status_at INTEGER,
  payment_sent_at INTEGER,                 -- guest reported send_payment returned
  tlc_expiry INTEGER,                      -- from hub pending_tlcs[].expiry
  fail_back_at INTEGER,
  guard_at INTEGER,
  alarm_at INTEGER,
  expected_tlc_expiry INTEGER NOT NULL,
  received_at INTEGER,
  resolve_requested_at INTEGER,
  resolved_at INTEGER,
  resolve_attempts INTEGER NOT NULL DEFAULT 0,
  release_latency_ms INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX holds_rsvp ON holds(rsvp_id);
CREATE INDEX holds_state ON holds(state);

CREATE TABLE checkins (
  id TEXT PRIMARY KEY,
  rsvp_id TEXT NOT NULL UNIQUE REFERENCES rsvps(id), -- one check-in per ticket
  method TEXT NOT NULL CHECK (method IN ('door_scan', 'name', 'online_code', 'self_code')),
  at INTEGER NOT NULL,
  guest_signature TEXT,
  payload TEXT NOT NULL DEFAULT '',
  door_token_id TEXT,
  stayed_at INTEGER,
  stayed_signature TEXT
);

CREATE TABLE door_tokens (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT 'Door 1',
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE code_nonces (
  nonce TEXT PRIMARY KEY,
  rsvp_id TEXT NOT NULL REFERENCES rsvps(id),
  purpose TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE receipts (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  rsvp_id TEXT NOT NULL REFERENCES rsvps(id),
  seq INTEGER NOT NULL,                    -- per-event sequence for the append-only log
  outcome TEXT NOT NULL,
  body TEXT NOT NULL,                      -- canonical JSON that was signed
  signature TEXT NOT NULL,                 -- Vowd Ed25519 log signature (base64url)
  prev_hash TEXT NOT NULL,                 -- SHA-256 of the previous entry's body+signature
  created_at INTEGER NOT NULL,
  UNIQUE (event_id, seq)
);

CREATE TABLE disputes (
  id TEXT PRIMARY KEY,
  rsvp_id TEXT NOT NULL REFERENCES rsvps(id),
  opened_at INTEGER NOT NULL,
  reason TEXT NOT NULL,
  resolution TEXT,
  resolved_at INTEGER
);

CREATE TABLE keysends (
  id TEXT PRIMARY KEY,
  payment_hash TEXT UNIQUE,
  target_pubkey TEXT NOT NULL,
  amount_shannons TEXT NOT NULL,
  purpose TEXT NOT NULL,
  source_hold_id TEXT REFERENCES holds(id),
  state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'succeeded', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE treasury_transfers (
  id TEXT PRIMARY KEY,
  guest_node_id TEXT NOT NULL REFERENCES guest_nodes(id),
  amount_shannons TEXT NOT NULL,
  tx_hash TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'committed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  dedupe_key TEXT UNIQUE,
  payload TEXT NOT NULL DEFAULT '{}',
  run_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'done', 'failed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX jobs_due ON jobs(state, run_at);

CREATE TABLE emails (
  id TEXT PRIMARY KEY,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  text_body TEXT NOT NULL,
  html_body TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'failed')),
  provider_id TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);

CREATE TABLE funnel_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT,
  session TEXT NOT NULL,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  duration_ms INTEGER
);
CREATE INDEX funnel_event ON funnel_events(event_id, kind);

CREATE TABLE alarms (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,                     -- 'hold' | 'event' | 'node' | 'treasury'
  scope_id TEXT,
  level TEXT NOT NULL CHECK (level IN ('info', 'warn', 'critical')),
  message TEXT NOT NULL,
  raised_at INTEGER NOT NULL,
  cleared_at INTEGER,
  UNIQUE (scope, scope_id, message)
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,                     -- 'guest:<rsvp>' | 'host:<id>' | 'door:<id>' | 'worker' | 'system'
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}'        -- JSON; never contains preimages, tokens or keys
);
CREATE INDEX audit_entity ON audit_log(entity, entity_id);

CREATE TABLE system_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE rate_limits (
  bucket TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);
`,
  },
  {
    id: 2,
    name: "hold_expiry_observed",
    sql: `ALTER TABLE holds ADD COLUMN tlc_expiry_observed INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    id: 3,
    name: "rsvp_device_and_secret_index",
    sql: `
ALTER TABLE rsvps ADD COLUMN device_id TEXT NOT NULL DEFAULT '';
CREATE INDEX rsvps_secret_hash ON rsvps(secret_hash);
`,
  },
  {
    id: 4,
    name: "quorum_doors_names_series",
    rebuildsTables: true,
    sql: `
-- Minimum seats: the event is confirmed once quorum_min seats are held (quorum_met_at), or
-- cancelled by the worker at quorum_decide_at if fewer were held then (quorum_failed_at).
ALTER TABLE events ADD COLUMN quorum_min INTEGER;
ALTER TABLE events ADD COLUMN quorum_decide_at INTEGER;
ALTER TABLE events ADD COLUMN quorum_met_at INTEGER;
ALTER TABLE events ADD COLUMN quorum_failed_at INTEGER;
-- Late arrivals: a check-in recorded after doors_close_at admits the guest and keeps the hold.
ALTER TABLE events ADD COLUMN doors_close_at INTEGER;
-- Recurring series: copies of one event share a series id.
ALTER TABLE events ADD COLUMN series_id TEXT;
CREATE INDEX events_series ON events(series_id) WHERE series_id IS NOT NULL;
CREATE INDEX events_quorum_due ON events(status, quorum_decide_at) WHERE quorum_min IS NOT NULL;

-- Opt-in first name shown on the public event page (normalised; NULL when not opted in).
ALTER TABLE rsvps ADD COLUMN public_first_name TEXT;

-- A late admit is not a check-in: its hold is kept (settled through its own guarded path), so it
-- lives apart from checkins and the "a hash with a check-in is never settled" rule is unchanged.
CREATE TABLE late_admits (
  id TEXT PRIMARY KEY,
  rsvp_id TEXT NOT NULL UNIQUE REFERENCES rsvps(id), -- one admit per ticket
  method TEXT NOT NULL CHECK (method IN ('door_scan', 'name', 'online_code', 'self_code')),
  at INTEGER NOT NULL,
  guest_signature TEXT,
  payload TEXT NOT NULL DEFAULT '',
  door_token_id TEXT
);
`,
    run: (db) => {
      widenRsvpStates(db);
      // The first name stops being public the moment the seat ends, whichever path ends it.
      db.exec(`
CREATE TRIGGER rsvps_public_name_cleared AFTER UPDATE OF state ON rsvps
WHEN NEW.public_first_name IS NOT NULL AND NEW.state IN ('released', 'returned', 'cancelled', 'kept')
BEGIN
  UPDATE rsvps SET public_first_name = NULL WHERE id = NEW.id;
END;
`);
    },
  },
  {
    id: 5,
    name: "luma_live_sync",
    sql: `
-- Live Luma guest sync. One Luma connection per host (a calendar API key, sealed), one linked
-- Luma event per Vowd event, and the latest guest snapshot (only what the dashboard shows).
CREATE TABLE luma_connections (
  host_id TEXT PRIMARY KEY REFERENCES hosts(id),
  api_key_enc TEXT NOT NULL,               -- AES-256-GCM sealed, associated data luma-key:<host_id>
  key_id TEXT NOT NULL,                    -- Luma's id for the key (apik-...)
  masked_key TEXT NOT NULL,                -- as Luma shows it, e.g. luma_sk_...vxFA
  calendar_id TEXT NOT NULL,
  calendar_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'refused')),
  last_error TEXT,
  blocked_until INTEGER NOT NULL DEFAULT 0, -- Luma answered 429: no call on this key before then
  hook_id TEXT UNIQUE,                     -- opaque id in our webhook URL
  webhook_id TEXT,                         -- Luma's webhook id, deleted on disconnect
  webhook_secret_enc TEXT,                 -- sealed, associated data luma-hook:<hook_id>
  webhook_note TEXT,                       -- why there is no webhook (never secret)
  last_webhook_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE luma_event_links (
  event_id TEXT PRIMARY KEY REFERENCES events(id),
  host_id TEXT NOT NULL REFERENCES hosts(id),
  luma_event_id TEXT NOT NULL,
  luma_event_name TEXT NOT NULL,
  luma_event_url TEXT NOT NULL DEFAULT '',
  luma_starts_at INTEGER,
  sync_state TEXT NOT NULL DEFAULT 'pending' CHECK (sync_state IN ('pending', 'ok', 'error')),
  last_synced_at INTEGER,
  last_attempt_at INTEGER,
  last_error TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  next_sync_at INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,  -- a sync in flight; a crashed one expires
  guest_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX luma_links_due ON luma_event_links(next_sync_at);
CREATE INDEX luma_links_luma_event ON luma_event_links(luma_event_id);

CREATE TABLE luma_guests (
  event_id TEXT NOT NULL REFERENCES events(id),
  email TEXT NOT NULL,                     -- trimmed and lower-cased
  name TEXT NOT NULL DEFAULT '',
  approval_status TEXT NOT NULL,           -- approved | pending_approval | waitlist
  checked_in_at INTEGER,                   -- Luma's own check-in (read-only)
  PRIMARY KEY (event_id, email)
);

CREATE TABLE luma_webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,            -- Webhook-Id header, for duplicate deliveries
  received_at INTEGER NOT NULL
);
`,
  },
  {
    id: 6,
    name: "approval_trusted_partial",
    rebuildsTables: true,
    sql: `
-- Approval: a guest's request locks the bond but waits for the host (rsvps.state 'requested');
-- unanswered requests are declined at approval_decide_at, before the event starts.
ALTER TABLE events ADD COLUMN approval_required INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN approval_decide_at INTEGER;
-- Trusted guests: the bond is waived for a wallet with at least trusted_min_checkins checked-in
-- events and nothing ever kept (rsvps.state 'waived': a confirmed seat with no hold).
ALTER TABLE events ADD COLUMN trusted_waiver INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN trusted_min_checkins INTEGER NOT NULL DEFAULT 2;
-- Partial forfeit: a late arrival keeps only this percent of the bond (two hold invoices per lock).
ALTER TABLE events ADD COLUMN late_share_pct INTEGER;

ALTER TABLE rsvps ADD COLUMN needs_approval INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rsvps ADD COLUMN approved_at INTEGER;
ALTER TABLE rsvps ADD COLUMN declined_at INTEGER;
ALTER TABLE rsvps ADD COLUMN bond_waived INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rsvps ADD COLUMN waived_at INTEGER;
CREATE INDEX rsvps_guest_node ON rsvps(guest_node_id) WHERE guest_node_id IS NOT NULL;

-- One lock attempt is one hold ('whole') or two ('share' then 'rest'), sharing rsvp_id + attempt.
ALTER TABLE holds ADD COLUMN part TEXT NOT NULL DEFAULT 'whole' CHECK (part IN ('whole', 'share', 'rest'));
CREATE INDEX holds_rsvp_attempt ON holds(rsvp_id, attempt);
`,
    run: (db) => {
      widenRsvpStatesTo(db, ["requested", "declined", "waived", "no_show"]);
      // public_first_name arrives with migration 4 (always applied first outside tests).
      const hasName = (db.pragma("table_info(rsvps)") as { name: string }[]).some((c) => c.name === "public_first_name");
      if (hasName) db.exec(`
CREATE TRIGGER rsvps_public_name_cleared_v6 AFTER UPDATE OF state ON rsvps
WHEN NEW.public_first_name IS NOT NULL AND NEW.state IN ('declined', 'no_show')
BEGIN
  UPDATE rsvps SET public_first_name = NULL WHERE id = NEW.id;
END;
`);
    },
  },
  {
    id: 7,
    name: "forfeit_destinations",
    sql: `
-- Named receiving nodes a host registers as destinations for kept bonds (for example a node a
-- charity runs). Verified like the host's own node; the node identity never changes after
-- registration (remove and add again instead), so a hold always resolves on its own node.
-- Removal is soft: holds keep pointing at the row.
CREATE TABLE host_destinations (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES hosts(id),
  label TEXT NOT NULL,                     -- typed by the host, shown to guests
  node_rpc_url TEXT NOT NULL,
  node_pubkey TEXT NOT NULL,
  node_token_enc TEXT,                     -- AES-256-GCM sealed invoice-only Biscuit token, associated data host-token:<host_id>
  hub_channel_id TEXT,
  hub_channel_outpoint TEXT,
  created_at INTEGER NOT NULL,
  removed_at INTEGER
);
CREATE INDEX host_destinations_host ON host_destinations(host_id);
CREATE UNIQUE INDEX host_destinations_live_node ON host_destinations(host_id, node_pubkey) WHERE removed_at IS NULL;

-- Where an event's kept bonds go: NULL is the host's own receiving node (as before).
ALTER TABLE events ADD COLUMN destination_id TEXT REFERENCES host_destinations(id);
-- The node a hold was created on: NULL is the host's own node. Set once, at creation.
ALTER TABLE holds ADD COLUMN destination_id TEXT REFERENCES host_destinations(id);
-- Preselected for new events only; changing it never touches existing events or holds.
ALTER TABLE hosts ADD COLUMN default_destination_id TEXT REFERENCES host_destinations(id);
`,
  },
  {
    id: 10,
    name: "event invites",
    sql: `
-- Invite-only deployments (mainnet): an RSVP needs this code from the host's invite link.
-- NULL means the event is open to anyone with its page link.
ALTER TABLE events ADD COLUMN invite_code TEXT;
`,
  },
  {
    id: 8,
    name: "attendance_badges",
    sql: `
-- Attendance badges: a Spore (DOB) per checked-in guest who asks for one, in one Spore cluster
-- per event, minted by the worker from the treasury. The guest opts in on the ticket.
ALTER TABLE events ADD COLUMN offer_badges INTEGER NOT NULL DEFAULT 1;

-- Every badge transaction, signed and stored before it is broadcast: after a crash the worker
-- rebroadcasts these exact bytes, and builds a new transaction only once this one can never commit.
CREATE TABLE badge_txs (
  tx_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('clusters', 'spores')),
  network TEXT NOT NULL,
  raw_tx TEXT NOT NULL,                    -- signed transaction (molecule, hex); public data, no secrets
  state TEXT NOT NULL CHECK (state IN ('built', 'sent', 'committed', 'abandoned')),
  fee_shannons TEXT NOT NULL,
  sends INTEGER NOT NULL DEFAULT 0,
  last_sent_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX badge_txs_state ON badge_txs(state);

CREATE TABLE badge_clusters (
  event_id TEXT PRIMARY KEY REFERENCES events(id),
  network TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('wanted', 'pending', 'live', 'failed')),
  cluster_id TEXT,                         -- Spore cluster id (type id args)
  type_hash TEXT,                          -- hash of the cluster type script (explorer collection id)
  tx_hash TEXT,
  capacity_shannons TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE badges (
  id TEXT PRIMARY KEY,
  rsvp_id TEXT NOT NULL UNIQUE REFERENCES rsvps(id), -- one badge per ticket
  event_id TEXT NOT NULL REFERENCES events(id),
  network TEXT NOT NULL,
  to_address TEXT NOT NULL,                -- the guest wallet's CKB address
  state TEXT NOT NULL CHECK (state IN ('requested', 'pending', 'minted', 'failed')),
  spore_id TEXT,
  tx_hash TEXT,
  capacity_shannons TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  requested_at INTEGER NOT NULL,
  minted_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX badges_state ON badges(state);
CREATE INDEX badges_event ON badges(event_id, state);
CREATE INDEX badges_tx ON badges(tx_hash) WHERE tx_hash IS NOT NULL;
`,
  },
  {
    id: 9,
    name: "stablecoin bonds",
    sql: `
-- What an event's bond is paid in (src/lib/shared/assets.ts): 'ckb' or the deployment's stablecoin.
-- events.bond_shannons and holds.amount_shannons are base units of this asset (shannons for CKB).
-- Fixed once the event is published, so every hold of an event is in the same asset.
ALTER TABLE events ADD COLUMN bond_asset TEXT NOT NULL DEFAULT 'ckb';
-- A gift may carry a stablecoin next to its CKB (NULL: CKB only). A wallet gets at most one gift
-- per asset; a wallet first funded for CKB gets a stablecoin top-up for its first stablecoin bond.
ALTER TABLE treasury_transfers ADD COLUMN udt_asset TEXT;
ALTER TABLE treasury_transfers ADD COLUMN udt_amount TEXT;
CREATE INDEX treasury_transfers_node_asset ON treasury_transfers(guest_node_id, udt_asset);
`,
  },
  {
    id: 11,
    name: "hold receiving node and recorded gift transactions",
    sql: `
-- The receiving node a hold was created on, recorded at creation (NULL for the hub). The hold is
-- always resolved there, even after the host or a destination points at another node. The token
-- is sealed with the host's associated data (host-token:<host_id>), like hosts.node_token_enc.
ALTER TABLE holds ADD COLUMN node_rpc_url TEXT;
ALTER TABLE holds ADD COLUMN node_pubkey TEXT;
ALTER TABLE holds ADD COLUMN node_token_enc TEXT;
-- Live holds from before: the node they resolve on today (their destination, or the host's node).
UPDATE holds SET
  node_rpc_url = COALESCE((SELECT d.node_rpc_url FROM host_destinations d WHERE d.id = holds.destination_id),
    (SELECT hs.node_rpc_url FROM rsvps r JOIN events e ON e.id = r.event_id JOIN hosts hs ON hs.id = e.host_id WHERE r.id = holds.rsvp_id AND hs.mode = 'host_node')),
  node_pubkey = COALESCE((SELECT d.node_pubkey FROM host_destinations d WHERE d.id = holds.destination_id),
    (SELECT hs.node_pubkey FROM rsvps r JOIN events e ON e.id = r.event_id JOIN hosts hs ON hs.id = e.host_id WHERE r.id = holds.rsvp_id AND hs.mode = 'host_node')),
  node_token_enc = CASE WHEN holds.destination_id IS NOT NULL
    THEN (SELECT d.node_token_enc FROM host_destinations d WHERE d.id = holds.destination_id)
    ELSE (SELECT hs.node_token_enc FROM rsvps r JOIN events e ON e.id = r.event_id JOIN hosts hs ON hs.id = e.host_id WHERE r.id = holds.rsvp_id AND hs.mode = 'host_node') END
WHERE receiver = 'host' AND state IN ('invoice_pending', 'invoice_open', 'held', 'cancel_requested', 'settle_requested', 'unknown');
-- A gift's signed transaction, recorded before it is broadcast, so a retry sends the same bytes
-- (it can only land once) instead of a new transaction from other cells.
ALTER TABLE treasury_transfers ADD COLUMN raw_tx TEXT;
`,
  },
  {
    id: 12,
    name: "wallet recovery: passkey salt backups, lost-channel closes, watchtower payouts",
    sql: `
-- The random salt a guest's passkey wallet derives its keys with (not secret: the keys also need
-- the passkey itself), by passkey credential id, so a browser whose data was cleared can rebuild
-- the same wallet. First write wins.
CREATE TABLE wallet_salts (
  credential_id TEXT PRIMARY KEY,
  salt TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- A restored wallet whose old channel was gone from the browser: Vowd's hub closed that channel
-- on chain so its money can come back to the wallet's own address.
CREATE TABLE channel_recoveries (
  channel_id TEXT PRIMARY KEY,
  guest_node_id TEXT NOT NULL REFERENCES guest_nodes(id),
  channel_outpoint TEXT,
  close_requested_at INTEGER NOT NULL,
  paid_out_at INTEGER
);
-- Money Vowd's watchtower settled from a closed guest channel into its own wallet (fnn's
-- watchtower pays a settlement to itself), forwarded to the guest's own address. The signed
-- transaction is stored before it is broadcast, so a retry can only land once.
CREATE TABLE watchtower_payouts (
  settle_tx_hash TEXT PRIMARY KEY,
  channel_outpoint TEXT,
  guest_node_id TEXT REFERENCES guest_nodes(id),
  to_address TEXT,
  amount_shannons TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'confirmed', 'skipped')),
  note TEXT,
  raw_tx TEXT,
  payout_tx_hash TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`,
  },
];

/**
 * Adds states to the rsvps.state CHECK by rebuilding the table from its own stored definition,
 * like widenRsvpStates: every column (whatever later or earlier migrations added), every row,
 * index and trigger is carried over. States already allowed are left alone.
 */
function widenRsvpStatesTo(db: Database.Database, states: string[]): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'rsvps'").get() as { sql: string };
  const check = /CHECK \(state IN \(([^)]*)\)\)/;
  const m = check.exec(table.sql);
  if (!m) throw new Error("rsvps.state CHECK not found");
  const missing = states.filter((s) => !m[1]!.includes(`'${s}'`));
  if (missing.length === 0) return;
  const created = table.sql
    .replace(check, (_m, list: string) => `CHECK (state IN (${list}, ${missing.map((s) => `'${s}'`).join(", ")}))`)
    .replace(/^CREATE TABLE\s+("?)rsvps\1/, "CREATE TABLE rsvps_widen");
  if (!created.startsWith("CREATE TABLE rsvps_widen")) throw new Error("unexpected rsvps definition");
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'rsvps' AND sql IS NOT NULL").all() as { sql: string }[];
  const triggers = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'rsvps'").all() as { sql: string }[];
  const cols = (db.pragma("table_info(rsvps)") as { name: string }[]).map((c) => `"${c.name}"`).join(", ");
  db.exec(created);
  db.exec(`INSERT INTO rsvps_widen (${cols}) SELECT ${cols} FROM rsvps`);
  db.exec("DROP TABLE rsvps");
  db.exec("ALTER TABLE rsvps_widen RENAME TO rsvps");
  for (const i of indexes) db.exec(i.sql);
  for (const t of triggers) db.exec(t.sql);
}
