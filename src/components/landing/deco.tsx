// Hairline drawings for the blueprint frames: a chip with pins, crossed boxes, tick rows, a patch of
// pixels, a slotted screw head and a ruler. Thin strokes in currentColor, so the frame sets their colour.

export function Chip({ className = "" }: { className?: string }) {
  const pins = [0, 1, 2, 3, 4, 5];
  return (
    <svg className={`deco ${className}`} viewBox="0 0 220 120" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <path d="M0 52H70M0 60H70M0 68H70M150 52H220M150 60H220M150 68H220" opacity="0.7" />
      <rect x="70" y="28" width="80" height="64" rx="3" />
      <rect x="82" y="40" width="56" height="40" rx="2" opacity="0.55" />
      {pins.map((i) => (
        <g key={i}>
          <path d={`M${80 + i * 12} 28V20M${80 + i * 12} 92V100`} />
          <rect x={78 + i * 12} y="16" width="4" height="4" />
          <rect x={78 + i * 12} y="100" width="4" height="4" />
        </g>
      ))}
      <path d="M152 44h6M152 76h6M62 44h6M62 76h6" />
      <circle cx="88" cy="46" r="2" />
    </svg>
  );
}

export function CrossBoxes({ count = 3, className = "" }: { count?: number; className?: string }) {
  return (
    <svg className={`deco ${className}`} viewBox={`0 0 ${count * 30 + 2} 32`} fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <g key={i} transform={`translate(${1 + i * 30} 1)`}>
          <rect width="30" height="30" />
          <path d="M0 0L30 30M30 0L0 30" />
        </g>
      ))}
    </svg>
  );
}

export function Ticks({ count = 12, className = "" }: { count?: number; className?: string }) {
  return (
    <svg className={`deco ${className}`} viewBox={`0 0 ${count * 4} 14`} fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <path key={i} d={`M${2 + i * 4} 0V14`} />
      ))}
    </svg>
  );
}

/** The cells of a pixel patch: [x, y, opacity]. A pure function of its inputs, so the same seed draws the same patch. */
function pixelCells(seed: number, cols: number, rows: number): [number, number, number][] {
  let s = seed;
  const rand = () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
  const cells: [number, number, number][] = [];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const density = (x / cols) * 0.9 + (y / rows) * 0.2;
      const v = rand();
      if (v < density * 0.75) cells.push([x, y, v < density * 0.35 ? 0.9 : 0.45]);
    }
  }
  return cells;
}

/** Filled squares that thicken to the right, like a dithered corner of a picture. */
export function Pixels({ seed = 7, cols = 14, rows = 6, className = "" }: { seed?: number; cols?: number; rows?: number; className?: string }) {
  const cells = pixelCells(seed, cols, rows);
  return (
    <svg className={`deco ${className}`} viewBox={`0 0 ${cols * 6} ${rows * 6}`} aria-hidden="true">
      {cells.map(([x, y, o], i) => (
        <rect key={i} x={x * 6} y={y * 6} width="5" height="5" fill="currentColor" opacity={o} />
      ))}
    </svg>
  );
}

export function Screw({ className = "" }: { className?: string }) {
  return (
    <svg className={`deco ${className}`} viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <circle cx="24" cy="24" r="18" />
      <rect x="11" y="21" width="26" height="6" rx="3" fill="currentColor" fillOpacity="0.35" />
    </svg>
  );
}

/** Ruler marks down one edge of a drawing board. */
export function Ruler({ marks = 12, className = "" }: { marks?: number; className?: string }) {
  return (
    <svg className={`deco ruler ${className}`} viewBox={`0 0 14 ${marks * 50}`} preserveAspectRatio="none" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      {Array.from({ length: marks * 5 }, (_, i) => (
        <path key={i} d={`M0 ${i * 10}H${i % 5 === 0 ? 10 : 5}`} />
      ))}
    </svg>
  );
}
