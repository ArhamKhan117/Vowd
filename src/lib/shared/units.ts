// Units used across Vowd. Fiber amounts are shannons (1 CKB = 10^8 shannons) carried as
// 0x-hex strings on the wire; Vowd keeps them as bigint in code and as decimal TEXT in SQLite.

export const SHANNONS_PER_CKB = 100_000_000n;

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

export function ckbToShannons(ckb: number | string): bigint {
  const [whole = "0", frac = ""] = String(ckb).split(".");
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(frac) || frac.length > 8) {
    throw new Error(`Invalid CKB amount: ${ckb}`);
  }
  return BigInt(whole) * SHANNONS_PER_CKB + BigInt(frac.padEnd(8, "0") || "0");
}

export function shannonsToCkbString(shannons: bigint | string): string {
  const v = BigInt(shannons);
  const sign = v < 0n ? "-" : "";
  const abs = v < 0n ? -v : v;
  const whole = abs / SHANNONS_PER_CKB;
  const frac = (abs % SHANNONS_PER_CKB).toString().padStart(8, "0").replace(/0+$/, "");
  return `${sign}${whole.toLocaleString("en-US")}${frac ? "." + frac : ""}`;
}

/** "100 CKB" */
export function formatCkb(shannons: bigint | string): string {
  return `${shannonsToCkbString(shannons)} CKB`;
}

export function toHex(n: bigint | number): string {
  const v = BigInt(n);
  if (v < 0n) throw new Error("Negative values cannot be hex-encoded for Fiber");
  return `0x${v.toString(16)}`;
}

export function fromHex(h: string | null | undefined): bigint {
  if (h === null || h === undefined || h === "") return 0n;
  if (!/^0x[0-9a-fA-F]+$/.test(h)) throw new Error(`Not a 0x-hex integer: ${h}`);
  return BigInt(h);
}

export function isHash32(v: unknown): v is string {
  return typeof v === "string" && /^0x[0-9a-f]{64}$/.test(v);
}

export function shortHash(h: string, chars = 6): string {
  if (h.length <= 2 + chars * 2) return h;
  return `${h.slice(0, 2 + chars)}...${h.slice(-chars)}`;
}
