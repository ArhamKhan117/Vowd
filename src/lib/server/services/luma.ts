// Luma URL prefill: reads a public lu.ma / luma.com event page once and pulls the title, times,
// time zone and place so the host does not retype them. It is a one-off prefill (labelled in the
// UI); the live guest sync is separate (luma-sync.ts, needs the host's Luma API key). Only https lu.ma and luma.com pages are fetched, redirects may not leave those
// hosts, and the read is capped at 5 seconds and 1 MB.
import { z } from "zod";
import { EgressError, guardedFetch } from "../auth/ssrf";
import { HttpError } from "../http";
import { isLumaUrl } from "./events";

export const lumaPrefillSchema = z.object({ url: z.string().trim().min(1).max(500) });

export interface LumaPrefillDto {
  title?: string;
  startsAt?: number;
  endsAt?: number;
  timezone?: string;
  place?: string;
  /** Always present: the prefill is a one-time copy. */
  note: string;
}

export const LUMA_NOTE = "Prefilled from the Luma page once; later changes on Luma do not carry over. Check the details.";
const TIMEOUT_MS = 5_000;
const MAX_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;

export async function lumaPrefill(rawUrl: string, opts: { fetchImpl?: typeof fetch } = {}): Promise<LumaPrefillDto> {
  if (!isLumaUrl(rawUrl)) throw new HttpError(400, "bad_luma_url", "Paste a link that starts with https://lu.ma/ or https://luma.com/.");
  const fetchImpl = opts.fetchImpl ?? guardedFetch({ maxBytes: MAX_BYTES });
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let url = new URL(rawUrl);
  let html: string | null = null;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetchImpl(url.href, {
        method: "GET",
        headers: { accept: "text/html", "user-agent": "VowdPrefill/1.0" },
        redirect: "manual",
        signal,
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) break;
        const next = new URL(loc, url);
        if (!isLumaUrl(next.href)) throw new HttpError(422, "luma_redirect", "That Luma link redirects away from Luma, so it was not read.");
        url = next;
        continue;
      }
      if (!res.ok) throw new HttpError(422, "luma_unreadable", `Luma answered with HTTP ${res.status}. Check the link or fill the fields by hand.`);
      const buf = await res.arrayBuffer();
      if (buf.byteLength > MAX_BYTES) throw new HttpError(422, "luma_unreadable", "That page is too large to read.");
      html = new TextDecoder().decode(buf);
      break;
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err instanceof EgressError && err.code === "too_large") throw new HttpError(422, "luma_unreadable", "That page is too large to read.");
    throw new HttpError(422, "luma_unreadable", "Could not read that Luma page in time. Fill the fields by hand.");
  }
  if (html === null) throw new HttpError(422, "luma_redirect", "That Luma link redirects too many times.");
  return { ...parseLumaHtml(html), note: LUMA_NOTE };
}

// ---------- parsing ----------

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => safeChar(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function safeChar(code: number): string {
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
}

function clean(s: string, max: number): string {
  return s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function metaContent(html: string, key: string): string | null {
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs: Record<string, string> = {};
    for (const a of m[0].matchAll(/([a-zA-Z_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      attrs[a[1]!.toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? "";
    }
    if ((attrs.property ?? attrs.name)?.toLowerCase() === key && attrs.content !== undefined) return decodeEntities(attrs.content);
  }
  return null;
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function isEventType(t: Json | undefined): boolean {
  if (typeof t === "string") return /Event$/.test(t);
  return Array.isArray(t) && t.some((x) => typeof x === "string" && /Event$/.test(x));
}

function findEvent(node: Json, depth = 0): Record<string, Json> | null {
  if (depth > 6 || node === null || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findEvent(n, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (isEventType(node["@type"])) return node;
  if (node["@graph"]) return findEvent(node["@graph"], depth + 1);
  return null;
}

function str(v: Json | undefined): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && !Array.isArray(v) && typeof v.name === "string") return v.name;
  return "";
}

function placeOf(loc: Json | undefined): string {
  if (!loc) return "";
  if (typeof loc === "string") return loc;
  if (Array.isArray(loc)) return placeOf(loc.find((l) => l && typeof l === "object" && !Array.isArray(l) && l["@type"] !== "VirtualLocation") ?? loc[0]);
  if (typeof loc !== "object") return "";
  if (loc["@type"] === "VirtualLocation") return "";
  const name = str(loc.name);
  let address = "";
  const a = loc.address;
  if (typeof a === "string") address = a;
  else if (a && typeof a === "object" && !Array.isArray(a)) {
    address = [a.streetAddress, a.addressLocality, a.addressRegion, a.addressCountry].map((x) => str(x)).filter(Boolean).join(", ");
  }
  if (name && address && address.includes(name)) return address;
  return [name, address].filter(Boolean).join(", ");
}

function parseDate(v: Json | undefined): number | undefined {
  if (typeof v !== "string") return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : undefined;
}

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function parseLumaHtml(html: string): Omit<LumaPrefillDto, "note"> {
  const out: Omit<LumaPrefillDto, "note"> = {};
  let event: Record<string, Json> | null = null;
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      event = findEvent(JSON.parse(m[1]!) as Json);
    } catch {
      continue;
    }
    if (event) break;
  }
  const og = metaContent(html, "og:title");
  const title = og ?? (event ? str(event.name) : "");
  if (title) out.title = clean(title.replace(/\s*[·|]\s*Luma\s*$/i, ""), 120);
  if (event) {
    const s = parseDate(event.startDate);
    const e = parseDate(event.endDate);
    if (s !== undefined) out.startsAt = s;
    if (e !== undefined && (s === undefined || e > s)) out.endsAt = e;
    const place = clean(placeOf(event.location), 300);
    if (place) out.place = place;
  }
  const tz = eventTimeZone(html, out.startsAt);
  if (tz) out.timezone = tz;
  return out;
}

/**
 * Luma pages carry many "timezone" keys (the organiser's calendar, hosts, guests, other cities).
 * The event's own zone sits in the event object next to its "start_at", so only a zone paired
 * with a start time counts, preferring the pair whose start matches the JSON-LD start.
 */
function eventTimeZone(html: string, startsAt: number | undefined): string | undefined {
  const pairs: { start: number; tz: string }[] = [];
  const patterns = [
    /"start_at"\s*:\s*"([^"]+)"[^{}]{0,600}?"timezone"\s*:\s*"([^"]+)"/g,
    /"timezone"\s*:\s*"([^"]+)"[^{}]{0,600}?"start_at"\s*:\s*"([^"]+)"/g,
  ];
  for (const [i, re] of patterns.entries()) {
    for (const m of html.matchAll(re)) {
      const start = Date.parse(i === 0 ? m[1]! : m[2]!);
      const tz = i === 0 ? m[2]! : m[1]!;
      if (Number.isFinite(start) && /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(tz) && isTimeZone(tz)) pairs.push({ start, tz });
    }
  }
  if (pairs.length === 0) return undefined;
  return (startsAt !== undefined ? pairs.find((p) => p.start === startsAt) : undefined)?.tz ?? pairs[0]!.tz;
}
