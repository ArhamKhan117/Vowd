// Row shapes as stored in SQLite (see migrations.ts). Times are ms; amounts are decimal TEXT.
import type {
  CancelReason,
  CheckinMethod,
  EventKind,
  EventStatus,
  ForfeitDestination,
  HoldPart,
  HoldProfile,
  HoldState,
  HostMode,
  RsvpState,
} from "@/lib/shared/domain";

export interface HostRow {
  id: string;
  email: string;
  name: string;
  mode: HostMode | null;
  node_rpc_url: string | null;
  node_pubkey: string | null;
  node_token_enc: string | null;
  hub_channel_id: string | null;
  hub_channel_outpoint: string | null;
  live_hold_cap: number;
  is_demo_node: number;
  /** Destination preselected for new events (migration 7); null is the host's own node. */
  default_destination_id?: string | null;
  created_at: number;
}

export interface EventRow {
  id: string;
  host_id: string;
  slug: string;
  title: string;
  description: string;
  starts_at: number;
  ends_at: number;
  timezone: string;
  kind: EventKind;
  place: string;
  call_link: string;
  capacity: number;
  bond_shannons: string;
  usd_label: string;
  cost_basis: string;
  release_cutoff_at: number;
  grace_minutes: number;
  luma_url: string;
  forfeit_destination: ForfeitDestination;
  hold_profile: HoldProfile;
  receiver: "host" | "hub";
  status: EventStatus;
  commitment_question: string;
  host_confirmed_at: number | null;
  code_secret_enc: string | null;
  venue_code_enc: string | null;
  settled_at: number | null;
  no_checkin_alerted_at: number | null;
  /** Minimum held seats, or null when the event has no minimum. */
  quorum_min: number | null;
  quorum_decide_at: number | null;
  quorum_met_at: number | null;
  quorum_failed_at: number | null;
  /** Check-ins recorded after this admit the guest but keep the hold. Null when off. */
  doors_close_at: number | null;
  series_id: string | null;
  /** 1: each guest's request waits for the host (approve or decline) before the seat is theirs. */
  approval_required: number;
  /** Requests not answered by then are declined and released free. Null when approval is off. */
  approval_decide_at: number | null;
  /** 1: guests whose wallet has a good record reserve without a bond. */
  trusted_waiver: number;
  /** The good record: at least this many checked-in Vowd events, and nothing ever kept. */
  trusted_min_checkins: number;
  /** Partial forfeit: percent of the bond a late arrival keeps; null keeps the whole bond. */
  late_share_pct: number | null;
  /** Where kept bonds go (migration 7): a host_destinations row, or null for the host's own node. */
  destination_id?: string | null;
  /** 1 when checked-in guests may collect an attendance badge (migration 8; defaults to 1). */
  offer_badges?: number;
  version: number;
  created_at: number;
  updated_at: number;
  /** Invite-only deployments: the code an RSVP needs (null: open event). */
  invite_code: string | null;  /** What the bond is paid in (migration 9): "ckb" or a stablecoin id from src/lib/shared/assets.ts. */
  bond_asset?: string;
}

export interface GuestRow {
  id: string;
  email: string;
  name: string;
  created_at: number;
}

export interface GuestNodeRow {
  id: string;
  guest_id: string | null;
  node_pubkey: string;
  ckb_address: string;
  channel_id: string | null;
  channel_outpoint: string | null;
  state: "new" | "funding" | "funded" | "channel_opening" | "ready" | "closed" | "failed";
  funding_tx_hash: string | null;
  funded_at: number | null;
  ready_at: number | null;
  device_id: string;
  created_at: number;
  updated_at: number;
}

export interface RsvpRow {
  id: string;
  event_id: string;
  guest_id: string;
  ticket_id: string;
  secret_hash: string;
  ticket_pubkey: string;
  guest_node_id: string | null;
  state: RsvpState;
  commitment_answered_at: number | null;
  seat_lease_expires_at: number | null;
  waitlist_position: number | null;
  offer_expires_at: number | null;
  late_release: number;
  released_at: number | null;
  ticket_token: string | null;
  /** Browser device id sent with the RSVP; gates one treasury gift per device per day. */
  device_id: string;
  /** Normalised first name the guest chose to show on the event page; null when not opted in. */
  public_first_name: string | null;
  /** 1 when the RSVP was made as a request on an approval event. */
  needs_approval: number;
  approved_at: number | null;
  declined_at: number | null;
  /** 1 when the bond was waived for this guest's record (state waived, or requested then waived). */
  bond_waived: number;
  waived_at: number | null;
  version: number;
  created_at: number;
  updated_at: number;
}

export interface HoldRow {
  id: string;
  rsvp_id: string;
  attempt: number;
  payment_hash: string;
  preimage_enc: string;
  invoice: string | null;
  amount_shannons: string;
  receiver: "host" | "hub";
  final_expiry_delta_ms: number;
  tlc_expiry_limit_ms: number;
  invoice_expiry_s: number;
  state: HoldState;
  cancel_reason: CancelReason | null;
  invoice_status: string | null;
  invoice_status_at: number | null;
  payment_sent_at: number | null;
  tlc_expiry: number | null;
  /** 1 when tlc_expiry was read from the hub's pending_tlcs, 0 while it is the expected value. */
  tlc_expiry_observed: number;
  /** "whole", or "share" / "rest" for the two holds of a partial-forfeit bond (same attempt). */
  part: HoldPart;
  fail_back_at: number | null;
  guard_at: number | null;
  alarm_at: number | null;
  expected_tlc_expiry: number;
  received_at: number | null;
  resolve_requested_at: number | null;
  resolved_at: number | null;
  resolve_attempts: number;
  release_latency_ms: number | null;
  last_error: string | null;
  /** The node this hold was created on (migration 7): a host_destinations row, or null for the host's own node. */
  destination_id?: string | null;
  /** The receiving node this hold was created on (migration 11; null for the hub and for older settled holds). */
  node_rpc_url?: string | null;
  node_pubkey?: string | null;
  /** That node's token, sealed with host-token:<host_id>. */
  node_token_enc?: string | null;
  created_at: number;
  updated_at: number;
}

export interface CheckinRow {
  id: string;
  rsvp_id: string;
  method: CheckinMethod;
  at: number;
  guest_signature: string | null;
  payload: string;
  door_token_id: string | null;
  stayed_at: number | null;
  stayed_signature: string | null;
}

/** A check-in recorded after the doors closed: the guest is in, the hold is kept. */
export interface LateAdmitRow {
  id: string;
  rsvp_id: string;
  method: CheckinMethod;
  at: number;
  guest_signature: string | null;
  payload: string;
  door_token_id: string | null;
}

export interface ReceiptRow {
  id: string;
  event_id: string;
  rsvp_id: string;
  seq: number;
  outcome: string;
  body: string;
  signature: string;
  prev_hash: string;
  created_at: number;
}

export interface HostDestinationRow {
  id: string;
  host_id: string;
  label: string;
  node_rpc_url: string;
  node_pubkey: string;
  node_token_enc: string | null;
  hub_channel_id: string | null;
  hub_channel_outpoint: string | null;
  created_at: number;
  removed_at: number | null;
}
