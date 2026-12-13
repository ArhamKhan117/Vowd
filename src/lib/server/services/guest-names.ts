// Opt-in social proof: "Ada, Grace and 9 others hold a seat". Only a first name the guest chose
// to show, normalised and capped, and only while their seat is held or they are checked in.
// Never an email or a full name, never on the attendance log; a trigger clears the name when the
// seat ends, and anonymizeGuest clears it with the rest of the guest's personal data.
import type { GuestsPreviewDto } from "@/lib/shared/api";
import type { Ctx } from "../context";

/** First names shown on the event page at most; everyone else is counted. */
export const PREVIEW_NAMES = 3;
/** Longest first name shown, in user-perceived characters. */
export const FIRST_NAME_MAX = 20;
/** RSVP states whose guest "holds a seat" for the preview. */
const PREVIEW_STATES = ["held", "waived", "checked_in", "admitted_late"] as const;

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

/**
 * The first word of a name as shown to other guests, or null if nothing presentable is left:
 * letters, combining marks, apostrophes and hyphens only, at most FIRST_NAME_MAX characters.
 * Anything that looks like an address or a number is refused rather than trimmed into one.
 */
export function publicFirstName(name: string): string | null {
  const first = name.normalize("NFKC").trim().split(/[\s\p{Z}]+/u)[0] ?? "";
  if (!first || /[@<>&"/\\:\p{N}]/u.test(first)) return null;
  const kept = first.replace(/[^\p{L}\p{M}'’-]/gu, "").replace(/^['’-]+|['’-]+$/gu, "");
  if (!/\p{L}/u.test(kept)) return null;
  const graphemes = [...segmenter.segment(kept)].map((s) => s.segment);
  return graphemes.slice(0, FIRST_NAME_MAX).join("");
}

export function guestsPreview(ctx: Pick<Ctx, "db">, eventId: string): GuestsPreviewDto {
  const marks = PREVIEW_STATES.map(() => "?").join(",");
  const total = (
    ctx.db.prepare(`SELECT COUNT(*) AS n FROM rsvps WHERE event_id = ? AND state IN (${marks})`).get(eventId, ...PREVIEW_STATES) as { n: number }
  ).n;
  const names = (
    ctx.db
      .prepare(
        `SELECT public_first_name AS name FROM rsvps WHERE event_id = ? AND state IN (${marks}) AND public_first_name IS NOT NULL
         ORDER BY created_at, rowid LIMIT ${PREVIEW_NAMES}`,
      )
      .all(eventId, ...PREVIEW_STATES) as { name: string }[]
  ).map((r) => r.name);
  return { names, others: Math.max(0, total - names.length) };
}
