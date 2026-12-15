// The guest wallet's link to Vowd's watchtower gateway. The URL carries a per-wallet token derived
// from the wallet's own Fiber key (one-way, so it reveals nothing about the key), so the same
// wallet reaches the same watches on every visit and no other wallet can change them.

const TOKEN_LABEL = "vowd-watchtower-v1:";

export async function watchtowerToken(fiberKey: Uint8Array): Promise<string> {
  const label = new TextEncoder().encode(TOKEN_LABEL);
  const data = new Uint8Array(label.length + fiberKey.length);
  data.set(label);
  data.set(fiberKey, label.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  data.fill(0);
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 48);
}

/** The gateway's health URL for its ws(s):// base. */
export function watchtowerHealthUrl(base: string): string {
  return `${base.replace(/^ws/, "http").replace(/\/+$/, "")}/health`;
}

/**
 * fiber-js refuses to start when its watchtower cannot be reached, so the wallet checks first and
 * starts without one (the built-in watchtower still runs while the page is open) when it is down.
 */
export async function watchtowerUp(base: string, timeoutMs = 4000): Promise<boolean> {
  try {
    const res = await fetch(watchtowerHealthUrl(base), { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    return ((await res.json()) as { ok?: unknown }).ok === true;
  } catch {
    return false;
  }
}

/** The channel ids the watchtower holds for this wallet, or null when it cannot say. */
export async function watchtowerChannels(base: string, token: string, timeoutMs = 4000): Promise<string[] | null> {
  try {
    const res = await fetch(`${base.replace(/^ws/, "http").replace(/\/+$/, "")}/s/${token}`, { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = (await res.json()) as { channels?: unknown };
    return Array.isArray(body.channels) ? body.channels.map((c) => String(c).toLowerCase()) : null;
  } catch {
    return null;
  }
}

/** The node's `standalone_watchtower_rpc_url` for this wallet, or null when none should be used. */
export async function watchtowerRpcUrl(base: string | null | undefined, fiberKey: Uint8Array): Promise<{ url: string; token: string } | null> {
  if (!base || !(await watchtowerUp(base))) return null;
  const token = await watchtowerToken(fiberKey);
  return { url: `${base.replace(/\/+$/, "")}/w/${token}`, token };
}
