// Calendar file for an event (RFC 5545). Times are written in UTC; it carries no personal data,
// and for online events the call link stays on the ticket page.
import { networkInfo, type FiberMode } from "@/lib/shared/network";
import type { EventRow } from "../db/rows";
import { bondPhrase, isAssetId } from "@/lib/shared/assets";

const CRLF = "\r\n";

/** 20261216T130000Z */
export function icsUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
}

export function icsEscape(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** Folds a content line at 75 octets without splitting a UTF-8 character. */
export function icsFold(line: string): string {
  const out: string[] = [];
  let current = "";
  let bytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch, "utf8");
    const limit = out.length === 0 ? 75 : 74; // continuation lines start with a space
    if (bytes + size > limit) {
      out.push(current);
      current = "";
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  out.push(current);
  return out.join(`${CRLF} `);
}

export function buildIcs(
  event: Pick<
    EventRow,
    "id" | "slug" | "title" | "description" | "starts_at" | "ends_at" | "kind" | "place" | "bond_shannons" | "status" | "version"
  > &
  Partial<Pick<EventRow, "bond_asset">
  >,
  opts: { publicUrl: string; now: number; mode?: FiberMode; noShow?: string },
): string {
  const base = opts.publicUrl.replace(/\/+$/, "");
  const url = `${base}/e/${event.slug}`;
  const location = event.kind === "online" ? "Online: the call link is on your ticket" : event.place;
  const terms = `Refundable hold of ${bondPhrase(event.bond_shannons, isAssetId(event.bond_asset) ? event.bond_asset : "ckb", networkInfo(opts.mode ?? "testnet").assetWords)}. Show up and it is released. ${opts.noShow ?? "Do not show and the host keeps it."}`;
  const description = [event.description.trim(), terms, `Your ticket and release link: ${url}`].filter(Boolean).join("\n\n");
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Vowd//Vowd//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${event.id}@vowd`,
    `SEQUENCE:${event.version}`,
    `DTSTAMP:${icsUtc(opts.now)}`,
    `DTSTART:${icsUtc(event.starts_at)}`,
    `DTEND:${icsUtc(event.ends_at)}`,
    `SUMMARY:${icsEscape(event.title)}`,
    `DESCRIPTION:${icsEscape(description)}`,
    ...(location ? [`LOCATION:${icsEscape(location)}`] : []),
    `URL:${url}`,
    `STATUS:${event.status === "cancelled" ? "CANCELLED" : "CONFIRMED"}`,
    "TRANSP:OPAQUE",
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return lines.map(icsFold).join(CRLF) + CRLF;
}

export function icsResponse(ics: string, slug: string): Response {
  return new Response(ics, {
    headers: {
      "content-type": "text/calendar; charset=utf-8",
      "content-disposition": `attachment; filename="${slug}.ics"`,
      "cache-control": "no-store",
    },
  });
}
