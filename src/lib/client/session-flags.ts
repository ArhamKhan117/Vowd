// In-tab flags that carry a guest's intent across soft navigation (never persisted).

const justReserved = new Set<string>();

/** The guest just tapped Reserve or Claim: the next screen may open the passkey prompt at once. */
export function markJustReserved(rsvpId: string): void {
  justReserved.add(rsvpId);
}

export function wasJustReserved(rsvpId: string): boolean {
  return justReserved.has(rsvpId);
}

export function clearJustReserved(rsvpId: string): void {
  justReserved.delete(rsvpId);
}

const releaseLinks = new Map<string, boolean>();

/**
 * The "release your seat" email link opens the ticket with ?release=1. Read it once per ticket
 * and drop it from the address bar so a reload does not reopen the confirmation.
 */
export function releaseLinkOpened(rsvpId: string): boolean {
  if (typeof window === "undefined") return false;
  const known = releaseLinks.get(rsvpId);
  if (known !== undefined) return known;
  const url = new URL(window.location.href);
  const opened = url.searchParams.get("release") === "1";
  releaseLinks.set(rsvpId, opened);
  if (opened) {
    url.searchParams.delete("release");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }
  return opened;
}
