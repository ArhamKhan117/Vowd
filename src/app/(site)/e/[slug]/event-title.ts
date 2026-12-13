// The event's title for the page's <title>, read on the server. On the split deployment (pages on
// Vercel, no database there) it comes from the backend's public event endpoint; where pages and
// API run together it is read straight from the database. Never throws: a title is not worth a
// failed page.

/** `title` is null when it could not be read in time; `found` is false when no public event has the slug. */
export type EventTitle = { found: false } | { found: true; title: string | null };

const TIMEOUT_MS = 1500;

export async function eventTitle(slug: string): Promise<EventTitle> {
  try {
    const backend = process.env.VOWD_BACKEND_ORIGIN?.replace(/\/$/, "");
    if (backend) {
      const res = await fetch(`${backend}/api/events/${encodeURIComponent(slug)}`, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
        next: { revalidate: 60 },
      });
      if (res.status === 404) return { found: false };
      if (!res.ok) return { found: true, title: null };
      const body = (await res.json()) as { title?: unknown };
      return { found: true, title: typeof body.title === "string" ? body.title : null };
    }
    const [{ getContext }, { loadPublicEvent }] = await Promise.all([import("@/lib/server/context"), import("@/lib/server/services/events-public")]);
    return { found: true, title: loadPublicEvent(getContext(), slug).event.title };
  } catch (err) {
    if (err instanceof Error && "status" in err && (err as { status: unknown }).status === 404) return { found: false };
    return { found: true, title: null };
  }
}
