// Cookie helpers. Reads parse the raw Cookie header (works for any Request, including tests and
// streaming handlers); writes go through NextResponse so attributes are serialised consistently.
import type { NextResponse } from "next/server";
import type { Config } from "../config";

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

export function secureCookies(config: Pick<Config, "VOWD_PUBLIC_URL">): boolean {
  return config.VOWD_PUBLIC_URL.startsWith("https:");
}

export function setCookie(
  res: NextResponse,
  config: Pick<Config, "VOWD_PUBLIC_URL">,
  name: string,
  value: string,
  opts: { maxAgeSeconds: number; sameSite?: "lax" | "strict" },
): void {
  res.cookies.set(name, value, {
    httpOnly: true,
    sameSite: opts.sameSite ?? "lax",
    secure: secureCookies(config),
    path: "/",
    maxAge: opts.maxAgeSeconds,
  });
}

export function clearCookie(res: NextResponse, config: Pick<Config, "VOWD_PUBLIC_URL">, name: string): void {
  res.cookies.set(name, "", { httpOnly: true, sameSite: "lax", secure: secureCookies(config), path: "/", maxAge: 0 });
}
