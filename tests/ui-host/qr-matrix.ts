// Renders text as a QR module matrix with the same library the ticket page uses, and turns it
// into camera-like pixels (RGBA for jsQR tests, Y4M video for Chrome's fake camera).
import { writeFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QRCodeSVG } from "qrcode.react";

export function qrMatrix(value: string): boolean[][] {
  const svg = renderToStaticMarkup(createElement(QRCodeSVG, { value, marginSize: 0, level: "M" }));
  const n = Number(/viewBox="0 0 (\d+) \d+"/.exec(svg)?.[1]);
  const dark = /<path fill="#000000" d="([^"]+)"/.exec(svg)?.[1] ?? "";
  const m = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
  for (const run of dark.matchAll(/M(\d+)[ ,](\d+)\s*h(\d+)/g)) {
    const [x0, y, w] = [Number(run[1]), Number(run[2]), Number(run[3])];
    for (let x = x0; x < x0 + w; x++) m[y]![x] = true;
  }
  return m;
}

/** A Y4M clip (C420) of the QR centred on a light background, for --use-file-for-fake-video-capture. */
export function writeQrY4m(file: string, value: string, width = 640, height = 480, frames = 10): void {
  const m = qrMatrix(value);
  const n = m.length;
  const scale = Math.floor((Math.min(width, height) * 0.8) / n);
  const size = n * scale;
  const ox = Math.floor((width - size) / 2);
  const oy = Math.floor((height - size) / 2);
  const y = Buffer.alloc(width * height, 235);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!m[r]![c]) continue;
      for (let dy = 0; dy < scale; dy++) y.fill(16, (oy + r * scale + dy) * width + ox + c * scale, (oy + r * scale + dy) * width + ox + (c + 1) * scale);
    }
  }
  const chroma = Buffer.alloc((width / 2) * (height / 2), 128);
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F10:1 Ip A1:1 C420jpeg\n`);
  const frame = Buffer.concat([Buffer.from("FRAME\n"), y, chroma, chroma]);
  writeFileSync(file, Buffer.concat([header, ...Array<Buffer>(frames).fill(frame)]));
}
