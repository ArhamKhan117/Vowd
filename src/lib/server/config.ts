// Server configuration from the environment, validated once. Secrets are never logged.
import { z } from "zod";
import { NETWORKS, networkOf } from "@/lib/shared/network";
import { resolveStablecoin, type AssetInfo } from "@/lib/shared/assets";

export const LUMA_API_DEFAULT = "https://public-api.luma.com";

const schema = z.object({
  VOWD_PUBLIC_URL: z.string().url().default("http://localhost:41000"),
  VOWD_DB_PATH: z.string().default("./data/vowd.db"),
  VOWD_SECRET_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, "VOWD_SECRET_KEY must be 64 hex chars"),
  VOWD_SESSION_SECRET: z.string().min(32),
  VOWD_ADMIN_SECRET: z.string().min(16),
  /** Ed25519 PKCS#8 (base64url) for the attendance log. */
  VOWD_LOG_KEY: z.string().min(40),
  /** testnet / mainnet: real fnn nodes on that chain; sim: the HTTP simulator from scripts/sim-fiber.ts (labelled SIM). */
  FIBER_MODE: z.enum(["testnet", "mainnet", "sim"]).default("testnet"),
  HUB_RPC_URL: z.string().url().default("http://127.0.0.1:41011"),
  /** Multiaddr prefix browsers dial for the hub (the hub's peer id is appended). */
  HUB_PUBLIC_MULTIADDR: z.string().default("/ip4/127.0.0.1/tcp/41010/ws"),
  HUB_TLC_EXPIRY_DELTA_MS: z.coerce.number().int().positive().default(4 * 60 * 60 * 1000),
  HOST_NODE_RPC_URL: z.string().url().default("http://127.0.0.1:41021"),
  HOST_NODE_TOKEN: z.string().optional(),
  /**
   * Public WebSocket base of Vowd's watchtower gateway (wss://...). Guest wallets report their
   * channel states there so the channel stays watched after the tab closes. Unset: no watchtower.
   */
  VOWD_WATCHTOWER_URL: z
    .string()
    .regex(/^wss?:\/\/[^\s/]+(\/[^\s]*)?$/, "VOWD_WATCHTOWER_URL must be a ws:// or wss:// URL")
    .optional(),
  /**
   * Other receiving nodes Vowd itself operates (comma-separated RPC URLs), for example the previous
   * node after HOST_NODE_RPC_URL moves to a new server: hosts whose holds are still on it keep
   * reaching it as a trusted private address until those holds resolve.
   */
  VOWD_TRUSTED_NODE_RPC_URLS: z
    .string()
    .optional()
    .transform((v) => (v ?? "").split(",").map((u) => u.trim()).filter(Boolean))
    .pipe(z.array(z.string().url())),
  SIM_FIBER_URL: z.string().url().default("http://127.0.0.1:41002"),
  /** Public CKB RPC with the indexer; defaults to the network's (see src/lib/shared/network.ts). */
  CKB_RPC_URL: z.string().url().optional(),
  TREASURY_KEY_FILE: z.string().default("./keys/treasury.key"),
  /**
   * The CKB key of Vowd's watchtower node, where fnn's watchtower pays the guest shares it settles
   * from closed channels; set on the app server so the worker forwards them to the guests.
   */
  WATCHTOWER_KEY_FILE: z.string().optional(),
  GUEST_GIFT_CKB: z.coerce.number().positive().default(600),
  GUEST_CHANNEL_CKB: z.coerce.number().positive().default(500),
  /**
   * The stablecoin a bond may be paid in besides CKB (src/lib/shared/assets.ts: vusd and rusd on
   * testnet, usdi on mainnet), or unset for CKB only. The hub and the receiving node must be fnn
   * nodes whose ckb.udt_whitelist lists it (scripts/nodes/usd-nodes.ts shows the config).
   */
  VOWD_STABLECOIN: z.string().optional(),
  /** A guest's stablecoin channel to the hub, in whole tokens: the stablecoin in a gift and the largest stablecoin bond. */
  GUEST_CHANNEL_STABLECOIN: z.coerce.number().positive().default(20),
  /** CKB sent with a stablecoin gift: the stablecoin channel's CKB reserve (181 CKB on testnet, partly covered by the stablecoin cell's own 142 CKB) plus a 61 CKB change cell and fees. */
  GUEST_GIFT_STABLECOIN_CKB: z.coerce.number().positive().default(200),
  /** Total stablecoin the treasury may ever give to guest wallets, in whole tokens (0: no total; must be set on mainnet). */
  VOWD_STABLECOIN_GIFT_BUDGET: z.coerce.number().nonnegative().default(0),
  TREASURY_FLOOR_CKB: z.coerce.number().nonnegative().default(5000),
  /** New guest wallets the treasury funds per rolling 24 hours, across every event. */
  GUEST_GIFTS_PER_DAY: z.coerce.number().int().nonnegative().default(200),
  /**
   * Attendance badges (Spore on CKB, paid by the treasury). Unset: on for testnet and sim, off on
   * mainnet, where they cost real CKB and must be switched on with "on".
   */
  VOWD_BADGES: z.enum(["on", "off"]).optional(),
  /**
   * What a new event's badges are: a Spore each, or Sorus badges, which lock no CKB (testnet only).
   * An event keeps the kind its first badge had.
   */
  VOWD_BADGE_KIND: z.enum(["spore", "sorus"]).default("spore"),
  /** Badges collected per rolling 24 hours across every event. */
  BADGES_PER_DAY: z.coerce.number().int().nonnegative().default(50),
  /** Badges one event may ever give out. */
  BADGES_PER_EVENT: z.coerce.number().int().nonnegative().default(100),
  /**
   * Total treasury CKB badges may ever take (the capacity of every badge and collection cell, plus
   * fees). 0: no total (testnet); must be positive on mainnet when badges are on.
   */
  VOWD_BADGE_BUDGET_CKB: z.coerce.number().nonnegative().default(0),
  /**
   * Network limits. Unset, each takes its network's default: none on testnet, a small capped
   * demo on mainnet (see NETWORK_LIMIT_DEFAULTS). 0 means no limit where a limit is optional.
   */
  /** "1" stops new RSVPs, new holds and new gifts; holds already taken resolve as normal. */
  VOWD_PAUSED: z.string().optional(),
  /** Largest bond a host may ask for, in CKB. */
  VOWD_MAX_BOND_CKB: z.coerce.number().nonnegative().optional(),
  /** Most seats an event may have. */
  VOWD_MAX_CAPACITY: z.coerce.number().int().nonnegative().optional(),
  /** Most holds live at once across every event and node. */
  VOWD_MAX_LIVE_HOLDS: z.coerce.number().int().nonnegative().optional(),
  /** Total the treasury may ever give to guest wallets, in CKB (0: no total). */
  VOWD_GIFT_BUDGET_CKB: z.coerce.number().nonnegative().optional(),
  /** Every event needs an invite link to RSVP ("1"); always on for mainnet. */
  VOWD_INVITE_ONLY: z.string().optional(),
  /** Comma-separated emails that may sign in as hosts (empty: anyone). Required on mainnet. */
  VOWD_HOST_ALLOWLIST: z
    .string()
    .optional()
    .transform((v) => (v ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean)),
  /** Links for the network switcher, "testnet=https://...,mainnet=https://..." (each Vowd site). */
  VOWD_NETWORK_LINKS: z.string().optional(),
  /** Left unset it means "dev" (mocked email); loadConfig records whether it was set. */
  MAIL_PROVIDER: z.enum(["dev", "resend"]).optional(),
  RESEND_API_KEY: z.string().optional(),
  /** Sender, e.g. "Vowd <tickets@your-domain>": the domain must be verified in Resend. */
  MAIL_FROM: z.string().default("Vowd <tickets@vowd.local>"),
  /** Optional address replies go to (for example the team's inbox). */
  MAIL_REPLY_TO: z.string().trim().max(254).optional(),
  /** Set to "1" to expose the dev mailbox page (mocked email) on non-local hosts. */
  VOWD_DEV_MAILBOX: z.string().optional(),
  /** "1" lets visitors open an isolated, labelled demo host account without email (hosted demo). */
  VOWD_DEMO_HOSTS: z.string().optional(),
  /**
   * The header our own reverse proxy sets to the visitor's address (Caddy: x-forwarded-for).
   * Unset, every forwarded-address header is ignored, since anyone can send one.
   */
  VOWD_TRUSTED_PROXY_HEADER: z
    .string()
    .trim()
    .toLowerCase()
    .refine((v) => v === "" || /^[a-z0-9-]{1,64}$/.test(v), "must be a header name such as x-forwarded-for")
    .transform((v) => v || undefined)
    .optional(),
  /**
   * Luma's public API. Fixed in production; only a loopback http address (a local fake for tests
   * and UI checks) may replace it, so host input can never steer where the host's key is sent.
   */
  LUMA_API_URL: z
    .string()
    .default(LUMA_API_DEFAULT)
    .refine((v) => v === LUMA_API_DEFAULT || /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/.test(v), `must be ${LUMA_API_DEFAULT} or a loopback http address`),
});

type Parsed = z.infer<typeof schema>;

export interface NetworkLimits {
  paused: boolean;
  /** 0: no limit. */
  maxBondCkb: number;
  maxCapacity: number;
  maxLiveHolds: number;
  giftBudgetCkb: number;
  inviteOnly: boolean;
}

/** Mainnet runs as a small, invite-only demo with real CKB unless the operator widens it. */
export const NETWORK_LIMIT_DEFAULTS: Record<"testnet" | "mainnet", Omit<NetworkLimits, "paused">> = {
  testnet: { maxBondCkb: 0, maxCapacity: 0, maxLiveHolds: 0, giftBudgetCkb: 0, inviteOnly: false },
  // Sized for a demo funded with about 3,500 CKB: eight sponsored guests, small bonds.
  mainnet: { maxBondCkb: 20, maxCapacity: 10, maxLiveHolds: 10, giftBudgetCkb: 1720, inviteOnly: true },
};

export type Config = Omit<Parsed, "MAIL_PROVIDER" | "CKB_RPC_URL"> & {
  MAIL_PROVIDER: "dev" | "resend";
  /** False when MAIL_PROVIDER was left unset and defaulted to "dev". */
  MAIL_PROVIDER_EXPLICIT: boolean;
  CKB_RPC_URL: string;
  limits: NetworkLimits;
  /** The stablecoin bonds may be paid in (VOWD_STABLECOIN), or null for CKB only. */
  stablecoin: AssetInfo | null;
  /** Other Vowd sites for the network switcher, current network included when configured. */
  networkLinks: { network: "testnet" | "mainnet"; url: string }[];
};

function parseNetworkLinks(v: string | undefined): Config["networkLinks"] {
  if (!v) return [];
  const links: Config["networkLinks"] = [];
  for (const part of v.split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = /^(testnet|mainnet)=(https?:\/\/[^\s,]+)$/.exec(part);
    if (!m) throw new Error(`Invalid Vowd configuration: VOWD_NETWORK_LINKS: "${part}" must look like testnet=https://...`);
    links.push({ network: m[1] as "testnet" | "mainnet", url: new URL(m[2]!).origin });
  }
  return links;
}

function parseStablecoin(network: "testnet" | "mainnet", v: string | undefined): AssetInfo | null {
  try {
    return resolveStablecoin(network, v);
  } catch (err) {
    throw new Error(`Invalid Vowd configuration: VOWD_STABLECOIN: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Applies network defaults and refuses settings that are unsafe with real funds. */
function finish(d: Parsed): Config {
  const { MAIL_PROVIDER, CKB_RPC_URL, ...rest } = d;
  const network = networkOf(d.FIBER_MODE);
  const defaults = NETWORK_LIMIT_DEFAULTS[network];
  const mainnet = d.FIBER_MODE === "mainnet";
  const limits: NetworkLimits = {
    paused: d.VOWD_PAUSED === "1",
    maxBondCkb: d.VOWD_MAX_BOND_CKB ?? defaults.maxBondCkb,
    maxCapacity: d.VOWD_MAX_CAPACITY ?? defaults.maxCapacity,
    maxLiveHolds: d.VOWD_MAX_LIVE_HOLDS ?? defaults.maxLiveHolds,
    giftBudgetCkb: d.VOWD_GIFT_BUDGET_CKB ?? defaults.giftBudgetCkb,
    inviteOnly: mainnet || d.VOWD_INVITE_ONLY === "1",
  };
  if (MAIL_PROVIDER === "resend") {
    if (!d.RESEND_API_KEY) throw new Error("Invalid Vowd configuration: MAIL_PROVIDER=resend needs RESEND_API_KEY");
    const from = /<([^>]+)>\s*$/.exec(d.MAIL_FROM)?.[1] ?? d.MAIL_FROM;
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(from) || /\.local$/i.test(from)) {
      throw new Error("Invalid Vowd configuration: MAIL_FROM must be an address on your domain verified in Resend, e.g. Vowd <tickets@example.org>");
    }
  }
  if (mainnet) {
    const refuse = (why: string): never => {
      throw new Error(`Invalid Vowd configuration for mainnet: ${why}`);
    };
    if (d.VOWD_DEMO_HOSTS === "1") refuse("VOWD_DEMO_HOSTS must be off (demo host accounts would receive real CKB on Vowd's node)");
    if (d.VOWD_DEV_MAILBOX === "1") refuse("VOWD_DEV_MAILBOX must be off (it would publish sign-in links)");
    if (d.VOWD_HOST_ALLOWLIST.length === 0) refuse("VOWD_HOST_ALLOWLIST must name the hosts allowed to sign in");
    if (d.VOWD_STABLECOIN && d.VOWD_STABLECOIN_GIFT_BUDGET <= 0) refuse("VOWD_STABLECOIN_GIFT_BUDGET must be positive when a stablecoin is enabled");
    if (d.VOWD_BADGE_KIND === "sorus") refuse("VOWD_BADGE_KIND=sorus is for testnet only");
    if (d.VOWD_BADGES === "on" && d.VOWD_BADGE_BUDGET_CKB <= 0) refuse("VOWD_BADGE_BUDGET_CKB must be positive when VOWD_BADGES is on");
    if (limits.maxBondCkb <= 0 || limits.maxCapacity <= 0 || limits.maxLiveHolds <= 0 || limits.giftBudgetCkb <= 0)
      refuse("VOWD_MAX_BOND_CKB, VOWD_MAX_CAPACITY, VOWD_MAX_LIVE_HOLDS and VOWD_GIFT_BUDGET_CKB must be positive");
  }
  return {
    ...rest,
    CKB_RPC_URL: CKB_RPC_URL ?? NETWORKS[network].defaultCkbRpcUrl,
    MAIL_PROVIDER: MAIL_PROVIDER ?? "dev",
    MAIL_PROVIDER_EXPLICIT: MAIL_PROVIDER !== undefined,
    limits,
    networkLinks: parseNetworkLinks(d.VOWD_NETWORK_LINKS),
    stablecoin: parseStablecoin(network, d.VOWD_STABLECOIN),
  };
}

let cached: Config | null = null;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid Vowd configuration: ${issues}`);
  }
  return finish(parsed.data);
}

export function getConfig(): Config {
  if (!cached) cached = loadConfig();
  return cached;
}

export function resetConfigForTests(): void {
  cached = null;
}
