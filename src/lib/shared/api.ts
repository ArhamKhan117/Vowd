// The HTTP contract between the browser and the Vowd backend. Both sides import these types.
// Amounts are shannons as decimal strings; times are ms since epoch (UTC).
import type { CheckinMethod, EventKind, EventStatus, HoldPart, HoldProfile, HostMode, RsvpState } from "./domain";
import type { FiberMode } from "./network";
import type { AssetId } from "./assets";

export interface ApiError {
  error: { code: string; message: string; [k: string]: unknown };
}

// ---------- public event ----------

/** Minimum seats: the event goes ahead only if `min` seats are held by `decideAt`. */
export interface QuorumDto {
  min: number;
  decideAt: number;
  /** Seats held right now (held, checked in or admitted late). */
  held: number;
  /** When the minimum was reached; the event is confirmed from then on. */
  metAt: number | null;
  /** When the worker cancelled the event for missing the minimum. */
  failedAt: number | null;
}

/** "Ada, Grace and 9 others hold a seat": opted-in first names only, everyone else counted. */
export interface GuestsPreviewDto {
  names: string[];
  others: number;
}

export interface PublicEventDto {
  id: string;
  slug: string;
  title: string;
  description: string;
  hostName: string;
  startsAt: number;
  endsAt: number;
  timezone: string;
  kind: EventKind;
  /** Physical place; for online events the call link is never public (ticket page only). */
  place: string;
  capacity: number;
  seatsHeld: number; // seat-occupying RSVPs
  waitlistCount: number;
  /** Base units of bondAsset (shannons for CKB). */
  bondShannons: string;
  /** What the bond is paid in (absent: CKB). */
  bondAsset?: AssetId;
  /** A stablecoin event: base units the guest's stablecoin channel to the hub holds. */
  guestChannelStablecoin?: string;
  usdLabel: string; // "(test CKB, label only)" is appended by the UI
  costBasis: string;
  releaseCutoffAt: number;
  graceMinutes: number;
  commitmentQuestion: string;
  status: EventStatus;
  holdProfile: HoldProfile;
  receiver: "host" | "hub";
  /** Host node runs on Vowd's server in the demo (label it), or fallback custodial mode. */
  receiverLabel: "host_node" | "host_node_demo" | "custodial_fallback";
  /** Where a kept bond goes: the host's own node (label is the host's name) or a destination the host named. */
  keptBondGoesTo?: { kind: "host" | "destination"; label: string };
  lockWindowOpensAt: number;
  hubPubkey: string;
  /** Multiaddr the browser node dials to reach the hub, including /p2p/<peer id>. */
  hubMultiaddr: string;
  ckbRpcUrl: string;
  fiberMode: FiberMode;
  /** Vowd's watchtower gateway (wss://...), or null when this deployment runs none. */
  watchtowerUrl: string | null;
  /** True when an RSVP needs the invite code from the host's invite link. */
  inviteOnly: boolean;
  guestChannelCkb: number;
  serverTime: number;
  quorum: QuorumDto | null;
  /** Arrivals after this are admitted but their hold is kept. Null when the host set no time. */
  doorsCloseAt: number | null;
  guestsPreview: GuestsPreviewDto;
  /** Each guest's request waits for the host; unanswered requests are declined at decideAt. Null when off. */
  approval: { decideAt: number } | null;
  /** The bond is waived for guests whose wallet has a good record. Null when off. */
  trustedWaiver: TrustedWaiverDto | null;
  /** Partial forfeit: a late arrival keeps only the share. Null when a late arrival keeps the whole bond. */
  lateShare: LateShareDto | null;
}

/** "At least minCheckins checked-in Vowd events and nothing ever kept", counted on the guest's wallet. */
export interface TrustedWaiverDto {
  minCheckins: number;
}

/** The two parts of a partial-forfeit bond: share rounds down, the rest gets the remainder. */
export interface LateShareDto {
  pct: number;
  shareShannons: string;
  restShannons: string;
}

export interface CreateRsvpRequest {
  name: string;
  email: string;
  commitment: true;
  /** Guest ticket key (WebCrypto ECDSA P-256 SPKI, base64url). */
  ticketPubkey: string;
  deviceId: string;
  /** Show the first name on the public event page while the seat is held. Off by default. */
  showFirstName?: boolean;
  /** The code from the host's invite link, on invite-only events. */
  invite?: string;
}

export interface CreateRsvpResponse {
  rsvpId: string;
  ticketId: string;
  /** Shown once; the browser stores it and sends it as x-vowd-rsvp-secret. */
  rsvpSecret: string;
  state: Extract<RsvpState, "reserved" | "waitlisted" | "requested">;
  waitlistPosition: number | null;
  seatLeaseExpiresAt: number | null;
}

// ---------- guest wallet onboarding ----------

export type GuestNodeState = "new" | "funding" | "funded" | "channel_opening" | "ready" | "closed" | "failed";

export interface RegisterGuestNodeRequest {
  rsvpId: string;
  nodePubkey: string;
  ckbAddress: string;
  /**
   * Proof that this browser already owns the wallet: the secret of an earlier RSVP this wallet
   * was registered with (only that browser holds it). Lets one wallet serve tickets booked with
   * different emails without letting anyone attach a wallet by its public key alone.
   */
  proof?: { rsvpId: string; rsvpSecret: string };
}

export interface GuestNodeDto {
  id: string;
  state: GuestNodeState;
  nodePubkey: string;
  ckbAddress: string;
  giftShannons: string;
  fundingTxHash: string | null;
  fundedAt: number | null;
  channelId: string | null;
  readyAt: number | null;
  /** Mocked funding: test CKB sent by Vowd's treasury. */
  mockedFunding: true;
  /** The latest stablecoin gift to this wallet, if any (base units of `asset`). */
  stablecoinGift?: { asset: AssetId; amount: string; state: "pending" | "sent" | "committed" | "failed"; txHash: string | null };
  /** A restored wallet whose old channel Vowd closed; its money is on its way back (since this time). */
  recoveringSince?: number | null;
}

export interface ReportChannelRequest {
  /** "lost": this wallet was rebuilt from its passkey and its old channel is gone from the browser. */
  state: "opening" | "ready" | "failed" | "closed" | "lost";
  channelId?: string;
  channelOutpoint?: string;
  detail?: string;
}

// ---------- lock ----------

export interface SendPaymentParamsDto {
  invoice: string;
  tlc_expiry_limit: string;
  max_fee_amount: string;
  hop_hints?: { pubkey: string; channel_outpoint: unknown; fee_rate: string; tlc_expiry_delta: string }[];
}

export interface LockPlanDto {
  holdId: string;
  paymentHash: string;
  invoice: string;
  amountShannons: string;
  receiver: "host" | "hub";
  sendPayment: SendPaymentParamsDto;
  tlcExpiryLimitMs: number;
  finalExpiryDeltaMs: number;
  expectedTlcExpiry: number;
  expectedGuardAt: number;
  hubPubkey: string;
  receiverPubkey: string | null;
  /** Which of the two holds of a partial-forfeit bond this plan pays; absent or "whole" otherwise. */
  part?: HoldPart;
  /** 0-based position of this part and how many parts the bond has (absent: one part). Pay them in order. */
  partIndex?: number;
  partCount?: number;  /** A stablecoin bond: the asset it is paid in (absent: CKB). The node pays over its channel for it. */
  asset?: AssetId;
}

/** POST /api/rsvps/[id]/waive-bond: proves this browser holds the wallet's record. */
export interface ClaimWaiverRequest {
  /** An earlier RSVP of the same wallet, signed with that RSVP's browser-held ticket key. */
  proof: { rsvpId: string; signature: string };
  /** This ticket's key over ticketTokenMessage(eventId, ticketId, WAIVED_QR_HASH): the door QR. */
  ticketSignature: string;
}

export type LockResponse =
  | { status: "ready"; plan: LockPlanDto; reused: boolean }
  /** A payment for this RSVP was already sent; never pay again, wait for the receiver. */
  | { status: "awaiting"; holdId: string; paymentHash: string };

export interface LockSentRequest {
  paymentHash: string;
  /** Guest signature over ticketTokenMessage(eventId, ticketId, paymentHash). */
  ticketSignature: string;
}

// ---------- ticket ----------

export type TicketStatus =
  | "waitlisted"
  | "offered"
  | "needs_setup" // reserved, no hold yet
  | "securing" // locking: invoice issued or payment in flight
  | "held"
  | "released"
  | "released_late"
  | "checked_in"
  | "kept"
  | "returned"
  | "event_cancelled"
  | "admitted_late" // arrived after the doors closed: let in, hold kept
  | "requested" // asked for a seat (bond locked or waived); the host is reviewing it
  | "declined" // the host declined, or nobody answered in time; the hold was released
  | "waived" // seat confirmed with no bond: the guest's attendance record
  | "no_show"; // bond waived, did not come; nothing kept

export interface HoldDto {
  holdId: string;
  paymentHash: string;
  state: string;
  amountShannons: string;
  receiver: "host" | "hub";
  invoiceStatus: string | null;
  invoiceStatusAt: number | null;
  /** Which RPC produced the status line, e.g. "get_invoice on host node". */
  statusSource: string;
  tlcExpiry: number | null;
  guardAt: number | null;
  receivedAt: number | null;
  resolvedAt: number | null;
  cancelReason: string | null;
  releaseLatencyMs: number | null;
  /** "share" / "rest" for the two holds of a partial-forfeit bond; absent or "whole" otherwise. */
  part?: HoldPart;
}

/** Where a request stands on an approval event. */
export interface ApprovalDto {
  state: "pending" | "approved" | "declined";
  /** Unanswered requests are declined at this time. */
  decideAt: number | null;
  /** When the host approved or declined (or the request expired). */
  at: number | null;
  /** Why it was declined: the host's decision, or nobody answered by decideAt. */
  declinedBy: "host" | "expired" | null;
}

export interface TicketDto {
  /** What the bond (hold amounts below) is paid in (absent: CKB). */
  bondAsset?: AssetId;
  rsvpId: string;
  ticketId: string;
  eventId: string;
  eventSlug: string;
  eventTitle: string;
  startsAt: number;
  endsAt: number;
  timezone: string;
  kind: EventKind;
  place: string;
  /** Only present once the hold is locked (online events). */
  callLink: string | null;
  guestName: string;
  state: RsvpState;
  status: TicketStatus;
  waitlistPosition: number | null;
  offerExpiresAt: number | null;
  seatLeaseExpiresAt: number | null;
  releaseCutoffAt: number;
  graceMinutes: number;
  lateRelease: boolean;
  hold: HoldDto | null;
  checkin: { method: CheckinMethod; at: number; stayedAt: number | null } | null;
  /** Set when the guest was admitted after the doors closed (not a check-in; the hold is kept). */
  lateAdmit: { method: CheckinMethod; at: number } | null;
  quorum: QuorumDto | null;
  doorsCloseAt: number | null;
  /** QR payload (VOWD1...) once signed at lock time. */
  ticketQr: string | null;
  /** Null when the event approves every RSVP at once. */
  approval: ApprovalDto | null;
  /** The bond was waived for this guest's attendance record: no hold, QR still valid. */
  bondWaived: boolean;
  /** This guest (by email) already has a Vowd wallet: a browser without one offers to restore it. */
  walletOnFile?: boolean;
  /** The event waives the bond for guests with a good record; null when off. */
  trustedWaiver: TrustedWaiverDto | null;
  /** Partial forfeit terms; null when a late arrival keeps the whole bond. */
  lateShare: LateShareDto | null;
  /** Every hold of the current attempt (share first) when the bond is in two parts; else empty. */
  holdParts: HoldDto[];
  /** "showed up 3 of 3" across hosts. */
  reliability: { attended: number; total: number };
  /** Ticket-level notices such as "Payments paused, your hold is safe". */
  notices: string[];
  /** The attendance badge section; null when the event offers none or the guest was not checked in. */
  badge?: BadgeDto | null;
  version: number;
  serverTime: number;
}

/**
 * An on-chain attendance badge (a Spore in the event's cluster) for a checked-in guest.
 * available: may be collected (opt-in); collecting: asked for, being minted; minted: in the wallet.
 */
export interface BadgeDto {
  state: "available" | "collecting" | "minted" | "failed" | "unavailable";
  /** Why it cannot be collected (unavailable) or what went wrong (failed). */
  note: string | null;
  network: "testnet" | "mainnet";
  /** The simulator mints nothing on chain. */
  simulated: boolean;
  sporeId: string | null;
  txHash: string | null;
  /** The badge's page on the CKB explorer, once minted. */
  explorerUrl: string | null;
  txUrl: string | null;
  /** The event's public attendance log, badges section. */
  logUrl: string;
  mintedAt: number | null;
}

/** Badges minted for an event, shown on its public attendance log. No wallet addresses. */
export interface PublicBadgesDto {
  network: "testnet" | "mainnet";
  simulated: boolean;
  clusterId: string | null;
  /** The event's badge collection on the CKB explorer. */
  collectionUrl: string | null;
  items: { sporeId: string; txHash: string; mintedAt: number; explorerUrl: string | null; txUrl: string | null }[];
}

export interface CodeNonceRequest {
  purpose: "online_code" | "self_code" | "stayed";
}

export interface CodeNonceResponse {
  nonce: string;
  expiresAt: number;
}

/** Venue self check-in code; served publicly only for the standing judge event. */
export interface VenueCodeDto {
  code: string;
}

export interface CodeCheckinRequest {
  code: string;
  nonce: string;
  /** Guest signature over codeCheckinMessage(ticketId, code, nonce, purpose). */
  signature: string;
  purpose: "online_code" | "self_code" | "stayed";
}

export interface ReportLatencyRequest {
  paymentHash: string;
  latencyMs: number;
  balanceBefore?: string;
  balanceAfter?: string;
}

// ---------- attendance log ----------

export interface AttendanceLogEntryDto {
  seq: number;
  ticketId: string;
  paymentHash: string | null;
  method: string;
  outcome: string;
  at: number;
  guestSignature: string | null;
  guestPubkey: string | null;
  signedMessage: string | null;
  prevHash: string;
  body: string;
  signature: string;
}

export interface AttendanceLogDto {
  eventId: string;
  slug: string;
  title: string;
  hostName: string;
  startsAt: number;
  endsAt: number;
  logPublicKey: string;
  algorithm: "Ed25519";
  verified: boolean;
  entries: AttendanceLogEntryDto[];
  /** Per ticket and outcome (the two entries of a two-part bond count once). no_bond: kept by the rule, but the bond was waived. */
  counts: { released: number; kept: number; returned: number; stayed: number; admitted_late: number; no_bond: number };
  /** Attendance badges minted for this event; null when the event offers none. */
  badges?: PublicBadgesDto | null;
}

// ---------- host ----------

export interface HostDto {
  id: string;
  email: string;
  name: string;
  mode: HostMode | null;
  nodeRpcUrl: string | null;
  nodePubkey: string | null;
  isDemoNode: boolean;
  hubChannelReady: boolean;
  liveHoldCap: number;
  /** Destination preselected for new events; null is the host's own node. */
  defaultDestinationId?: string | null;
  csrfToken: string;
}

/** A named receiving node for kept bonds (GET /api/host/destinations). */
export interface DestinationDto {
  id: string;
  label: string;
  nodeRpcUrl: string;
  nodePubkey: string;
  hubChannelReady: boolean;
  /** node_info answered with the registered pubkey (checked at most every 15 s). */
  reachable: boolean;
  liveHolds: number;
  /** Draft or published events that send kept bonds here. */
  eventsUsing: number;
  isDefault: boolean;
  createdAt: number;
}

export interface AddDestinationRequest {
  label: string;
  rpcUrl: string;
  token: string;
}

export interface ConnectNodeRequest {
  rpcUrl: string;
  token: string;
}

export interface NodeTestResult {
  ok: boolean;
  pubkey?: string;
  version?: string;
  network?: string;
  probeInvoice?: "created_and_cancelled" | "failed";
  error?: string;
}

export interface EventInput {
  title: string;
  description?: string;
  startsAt: number;
  endsAt: number;
  timezone: string;
  kind: EventKind;
  place?: string;
  callLink?: string;
  capacity: number;
  /** The bond in whole units of bondAsset (CKB unless bondAsset names the stablecoin). */
  bondCkb: number;
  /** What the bond is paid in (absent: CKB). Frozen once guests hold seats. */
  bondAsset?: AssetId;
  usdLabel?: string;
  costBasis?: string;
  releaseCutoffAt: number;
  graceMinutes: number;
  lumaUrl?: string;
  forfeitDestination?: "host" | "charity";
  /** Where kept bonds go: one of the host's destinations, or null for the host's own node. */
  destinationId?: string | null;
  holdProfile?: HoldProfile;
  commitmentQuestion?: string;
  /** Minimum held seats; null or absent for none. */
  quorumMin?: number | null;
  /** When the minimum is decided; defaults to the free release time. */
  quorumDecideAt?: number | null;
  /** Doors close (between start and end); null or absent for no late-arrival rule. */
  doorsCloseAt?: number | null;
  /** Approve each guest. */
  approvalRequired?: boolean;
  /** Unanswered requests are declined then; defaults to 2 hours before the start. */
  approvalDecideAt?: number | null;
  /** Skip the bond for guests with a good record. */
  trustedWaiver?: boolean;
  /** The good record: at least this many checked-in Vowd events (default 2). */
  trustedMinCheckins?: number;
  /** Percent of the bond a late arrival keeps (needs doors close); null or absent keeps the whole bond. */
  lateSharePct?: number | null;
  /** Checked-in guests may collect an attendance badge (default on). */
  offerBadges?: boolean;
}

export type RepeatFrequency = "weekly" | "biweekly" | "monthly";

export interface RepeatEventRequest {
  frequency: RepeatFrequency;
  /** Copies to create, 1 to 12. */
  count: number;
  /** Publish the copies at once; otherwise they are drafts. */
  publish: boolean;
}

export interface SeriesEventDto {
  id: string;
  slug: string;
  title: string;
  startsAt: number;
  endsAt: number;
  timezone: string;
  status: EventStatus;
}

export interface RepeatEventResponse {
  seriesId: string;
  created: SeriesEventDto[];
  /** Copies that could not be published (they stay drafts), with the reason. */
  notPublished: { id: string; reason: string }[];
}

export interface HostEventDto extends PublicEventDto {
  lumaUrl: string;
  callLink: string;
  forfeitDestination: "host" | "charity";
  destinationId?: string | null;
  hostConfirmedAt: number | null;
  settledAt: number | null;
  shareUrl: string;
  logUrl: string;
  seriesId: string | null;
  /** Checked-in guests may collect an attendance badge; badgesAvailable is false when the site has them off. */
  offerBadges?: boolean;
  badgesAvailable?: boolean;
}

export interface DashboardHoldRow {
  rsvpId: string;
  ticketId: string;
  name: string;
  email: string;
  rsvpState: RsvpState;
  ticketStatus: TicketStatus;
  waitlistPosition: number | null;
  hold: HoldDto | null;
  checkin: { method: CheckinMethod; at: number } | null;
  lateAdmit: { method: CheckinMethod; at: number } | null;
  lateRelease: boolean;
  createdAt: number;
  /** The host sees only that the bond was waived, never the guest's other events. */
  bondWaived: boolean;
  approval: ApprovalDto | null;
  /** Both holds when the bond is in two parts (share first); else empty. */
  holdParts: HoldDto[];
}

export interface DashboardDto {
  event: HostEventDto;
  counts: {
    rsvps: number;
    held: number;
    released: number;
    checkedIn: number;
    noShows: number;
    kept: number;
    returned: number;
    waitlisted: number;
    admittedLate: number;
    /** Requests waiting for the host (approval events). */
    requests: number;
    /** Seats confirmed with the bond waived (trusted guests). */
    waived: number;
  };
  rows: DashboardHoldRow[];
  /** Every event in this event's series (this one included), by start; null when not in one. */
  series: SeriesEventDto[] | null;
  alarms: { id: string; level: "info" | "warn" | "critical"; message: string; raisedAt: number }[];
  /** "Rebuilt N holds from node state" after a restart, with when. */
  reconciliation: { at: number; rebuilt: number; message: string } | null;
  nodes: { hubOk: boolean; receiverOk: boolean; pendingTlcs: number | null; tlcCap: 125 };
  paymentsPaused: boolean;
  version: number;
  serverTime: number;
}

export interface OnlineCodeDto {
  code: string;
  windowStartedAt: number;
  rotatesAt: number;
  minuteOfEvent: number;
  joined: number;
  stayed: number;
}

export interface DoorLinkDto {
  id: string;
  label: string;
  url: string;
  createdAt: number;
  revokedAt: number | null;
}

export type ScanResultDto =
  | {
      result: "checked_in";
      name: string;
      ticketId: string;
      releaseStatus: "released" | "release_sent" | "no_hold";
      at: number;
    }
  /** Arrived after the doors closed: admitted, and the hold is kept per the host's rule. */
  | { result: "admitted_late"; name: string; ticketId: string; at: number; holdKept: boolean; restReleased?: boolean }
  | { result: "duplicate"; name: string; ticketId: string; at: number; byDoor: string; late?: boolean }
  | { result: "invalid"; reason: string }
  | { result: "wrong_event"; reason: string }
  | { result: "not_admissible"; name: string; ticketId: string; reason: string };

export interface DoorGuestDto {
  rsvpId: string;
  ticketId: string;
  name: string;
  status: TicketStatus;
  checkedInAt: number | null;
}

export interface AdminOverviewDto {
  nodes: {
    name: string;
    ok: boolean;
    pubkey: string | null;
    version: string | null;
    channels: { peer: string; state: string; localBalance: string; remoteBalance: string; pendingTlcs: number; asset?: AssetId }[];
    error?: string;
  }[];
  treasury: { address: string | null; balanceShannons: string | null; floorShannons: string };
  alarms: { id: string; scope: string; level: string; message: string; raisedAt: number; clearedAt: number | null }[];
  reconciliation: { at: number; rebuilt: number; message: string } | null;
  holdsByState: Record<string, number>;
  recentAudit: { at: number; actor: string; entity: string; entityId: string; action: string }[];
}

// ---------- Luma live sync (host console) ----------

/** GET /api/host/luma: the host's Luma connection. The API key itself never leaves the server. */
export interface LumaConnectionDto {
  calendarName: string;
  /** As Luma shows it, e.g. "luma_sk_...vxFA". */
  maskedKey: string;
  status: "active" | "refused";
  lastError: string | null;
  /** Luma pushes changes to Vowd (seconds) or Vowd only polls (every few minutes). */
  webhook: "active" | "off";
  webhookNote: string | null;
  connectedAt: number;
}

/** GET /api/host/luma/events: events on the connected calendar, for the picker. */
export interface LumaEventOptionDto {
  id: string;
  name: string;
  startsAt: number | null;
  endsAt: number | null;
  timezone: string;
  url: string;
}

export interface LumaEventsDto {
  events: LumaEventOptionDto[];
  /** The Luma event matching this Vowd event's saved Luma link, when there is one. */
  suggestedId: string | null;
}

export type LumaGuestStatus = "approved" | "pending_approval" | "waitlist";

export interface LumaLinkDto {
  lumaEventId: string;
  name: string;
  url: string;
  startsAt: number | null;
  syncState: "pending" | "ok" | "error";
  lastSyncedAt: number | null;
  lastError: string | null;
  nextSyncAt: number | null;
  /** True while the event is upcoming or live, when the worker keeps it fresh. */
  autoSync: boolean;
}

export interface LumaLiveRow {
  name: string;
  email: string;
  lumaStatus: LumaGuestStatus;
  lumaCheckedIn: boolean;
  /** The Vowd ticket for this email, if any. */
  vowd: TicketStatus | null;
  ticketId: string | null;
}

export interface LumaLiveMatchDto {
  lumaGuests: number;
  /** On Luma and holding a bond (or already checked in or kept) on Vowd. */
  bonded: number;
  /** Registered on Luma but no bond on Vowd yet. */
  lumaOnly: number;
  /** On Vowd but not registered on Luma. */
  vowdOnly: number;
  lumaCheckedIn: number;
  bondedRows: LumaLiveRow[];
  lumaOnlyRows: LumaLiveRow[];
  vowdOnlyRows: { name: string; email: string; status: TicketStatus; ticketId: string }[];
}

/** GET /api/host/events/:id/luma: everything the Luma panel on the event dashboard shows. */
export interface LumaPanelDto {
  connection: LumaConnectionDto | null;
  link: LumaLinkDto | null;
  match: LumaLiveMatchDto | null;
}

/** GET /api/public/feed: the landing page's totals and next open events. */
export interface PublicFeedDto {
  totals: { events: number; rsvps: number; holdsLive: number; checkedIn: number; kept: number };
  /** Empty on mainnet, where every event is invite only. */
  upcoming: {
    slug: string;
    title: string;
    startsAt: number;
    endsAt: number;
    timezone: string;
    kind: "in_person" | "online";
    place: string;
    capacity: number;
    seatsTaken: number;
    bondShannons: string;
    bondAsset: AssetId;
  }[];
}

/** GET /api/public-config: deployment facts some labels depend on. */
export interface PublicConfigDto {
  fiberMode: FiberMode;
  /** "live" once an email provider is configured; until then mail goes to the dev mailbox. */
  emailDelivery: "live" | "dev_mailbox";
  /** The Vowd sites for each network, for the switcher (empty when only one is configured). */
  networks: { network: "testnet" | "mainnet"; url: string; current: boolean }[];
  /** True when new RSVPs and holds are paused on this deployment. */
  paused: boolean;
  /** True when an RSVP needs the event's invite link. */
  inviteOnly: boolean;
  /** The stablecoin hosts may ask bonds in besides CKB; maxBond is a guest's stablecoin channel. */
  stablecoin?: { id: AssetId; symbol: string; name: string; decimals: number; maxBond: number; standInFor?: AssetId };
}
