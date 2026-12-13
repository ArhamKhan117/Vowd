// Egress guard for URLs that a host supplies (their node's RPC address) or that point at third
// parties (Luma pages). The backend must never be steered into talking to itself, the private
// network or a cloud metadata service. Two layers:
// - assertPublicUrl: http(s) only, no credentials, https unless the URL is one Vowd itself
//   configured, and every DNS answer must be a public address.
// - guardedFetch: re-checks the address at connect time through a custom DNS lookup (so a name
//   that re-resolves to a private address after the first check is still refused), never follows
//   redirects and caps the response size.
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { lookup as dnsLookupAsync } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

export class EgressError extends Error {
  constructor(
    readonly code: "bad_url" | "blocked_address" | "dns_failed" | "too_large",
    message: string,
  ) {
    super(message);
    this.name = "EgressError";
  }
}

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT (also some cloud metadata, e.g. 100.100.100.200)
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, including 169.254.169.254 metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved and broadcast
] as const) {
  blocked.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 96], // unspecified, loopback and the deprecated IPv4-compatible range (::a.b.c.d)
  ["64:ff9b::", 96], // NAT64 can reach private IPv4 space
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 32], // Teredo
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4 embeds arbitrary IPv4
  ["fc00::", 7], // unique local, including fd00:ec2::254 metadata
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(net, prefix, "ipv6");
}

/** True for any address that is not a public unicast address (IPv4-mapped IPv6 included). */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, "ipv4");
  if (family === 6) return blocked.check(address, "ipv6");
  return true;
}

function bareHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

export function normalizeUrl(raw: string): string | null {
  try {
    return new URL(raw).href;
  } catch {
    return null;
  }
}

export interface PublicUrlCheck {
  url: URL;
  /** The URL is one Vowd configured itself (exempt from the public-address rule). */
  trusted: boolean;
}

/**
 * Validates a URL before any request. `trustedUrls` are exact URLs Vowd itself configured (its
 * own demo node); everything else must be https and resolve only to public addresses.
 */
export async function assertPublicUrl(raw: string, opts: { trustedUrls?: string[] } = {}): Promise<PublicUrlCheck> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new EgressError("bad_url", "That is not a valid address.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new EgressError("bad_url", "Only http and https addresses are allowed.");
  if (url.username || url.password) throw new EgressError("bad_url", "Put the access token in its own field, not in the address.");
  const trusted = (opts.trustedUrls ?? []).map(normalizeUrl).includes(url.href);
  if (trusted) return { url, trusted };
  if (url.protocol !== "https:") throw new EgressError("bad_url", "Use an https address so the access token is encrypted in transit.");
  const host = bareHost(url);
  if (isIP(host)) {
    if (isBlockedAddress(host)) throw new EgressError("blocked_address", "That address is on a private or reserved network.");
    return { url, trusted };
  }
  let answers: LookupAddress[];
  try {
    answers = await dnsLookupAsync(host, { all: true, verbatim: true });
  } catch {
    throw new EgressError("dns_failed", "That host name could not be found.");
  }
  if (answers.length === 0) throw new EgressError("dns_failed", "That host name could not be found.");
  if (answers.some((a) => isBlockedAddress(a.address))) {
    throw new EgressError("blocked_address", "That host name points to a private or reserved network.");
  }
  return { url, trusted };
}

/** DNS lookup for outgoing sockets that refuses private and reserved answers at connect time. */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { all: true, verbatim: true, ...(typeof options.family === "number" ? { family: options.family } : {}) }, (err, addresses) => {
    if (err) {
      callback(err, "", 0);
      return;
    }
    const list = addresses as LookupAddress[];
    if (list.length === 0 || list.some((a) => isBlockedAddress(a.address))) {
      const e: NodeJS.ErrnoException = Object.assign(new Error("address not allowed"), { code: "EBLOCKED" });
      callback(e, "", 0);
      return;
    }
    if (options.all) callback(null, list);
    else callback(null, list[0]!.address, list[0]!.family);
  });
};

const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

/**
 * A fetch for untrusted destinations: public addresses only (checked at connect time), no
 * redirects (a 3xx comes back as-is), string bodies only and at most `maxBytes` of response.
 */
export function guardedFetch(opts: { maxBytes?: number } = {}): typeof fetch {
  const maxBytes = opts.maxBytes ?? 1024 * 1024;
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new EgressError("bad_url", "Only http and https addresses are allowed.");
    const host = bareHost(url);
    if (isIP(host) && isBlockedAddress(host)) throw new EgressError("blocked_address", "That address is on a private or reserved network.");
    if (init?.body !== undefined && init.body !== null && typeof init.body !== "string") {
      throw new TypeError("guardedFetch only sends string bodies");
    }
    const body = typeof init?.body === "string" ? init.body : undefined;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));
    const lib = url.protocol === "https:" ? https : http;
    return new Promise<Response>((resolve, reject) => {
      const req = lib.request(
        url,
        { method: init?.method ?? "GET", headers, lookup: guardedLookup, signal: init?.signal ?? undefined },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
              req.destroy(new EgressError("too_large", "The response was too large."));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            const status = res.statusCode ?? 502;
            const h = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (Array.isArray(v)) for (const item of v) h.append(k, item);
              else if (v !== undefined) h.set(k, v);
            }
            try {
              resolve(new Response(NULL_BODY_STATUS.has(status) ? null : Buffer.concat(chunks), { status, headers: h }));
            } catch (e) {
              reject(e);
            }
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  };
  return impl as typeof fetch;
}
