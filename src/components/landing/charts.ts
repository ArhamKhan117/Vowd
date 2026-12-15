// Chart geometry for the hero readouts: a smooth line that never overshoots its points, and a scale.

export type Pt = { x: number; y: number };

/** A monotone cubic curve through `pts` (sorted by x), as an SVG path (Fritsch and Carlson). */
export function monotonePath(pts: Pt[]): string {
  const n = pts.length;
  if (n === 0) return "";
  if (n === 1) return `M${pts[0]!.x} ${pts[0]!.y}`;
  const dx: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    dx.push(pts[i + 1]!.x - pts[i]!.x);
    slope.push((pts[i + 1]!.y - pts[i]!.y) / (dx[i] || 1));
  }
  const m: number[] = [slope[0]!];
  for (let i = 1; i < n - 1; i++) m.push(slope[i - 1]! * slope[i]! <= 0 ? 0 : (slope[i - 1]! + slope[i]!) / 2);
  m.push(slope[n - 2]!);
  for (let i = 0; i < n - 1; i++) {
    if (slope[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const a = m[i]! / slope[i]!;
    const b = m[i + 1]! / slope[i]!;
    const h = Math.hypot(a, b);
    if (h > 3) {
      m[i] = (3 * a * slope[i]!) / h;
      m[i + 1] = (3 * b * slope[i]!) / h;
    }
  }
  let d = `M${r(pts[0]!.x)} ${r(pts[0]!.y)}`;
  for (let i = 0; i < n - 1; i++) {
    const p = pts[i]!;
    const q = pts[i + 1]!;
    const h = dx[i]! / 3;
    d += `C${r(p.x + h)} ${r(p.y + m[i]! * h)} ${r(q.x - h)} ${r(q.y - m[i + 1]! * h)} ${r(q.x)} ${r(q.y)}`;
  }
  return d;
}

const r = (v: number) => Math.round(v * 10) / 10;

/** Places values in a box: x evenly spaced, y from `min` (bottom) to `max` (top). */
export function toPoints(values: number[], w: number, h: number, pad: { l: number; r: number; t: number; b: number }, min = 0, max = Math.max(...values, 1)): Pt[] {
  const span = max - min || 1;
  const step = values.length > 1 ? (w - pad.l - pad.r) / (values.length - 1) : 0;
  return values.map((v, i) => ({ x: pad.l + i * step, y: pad.t + (1 - (v - min) / span) * (h - pad.t - pad.b) }));
}
