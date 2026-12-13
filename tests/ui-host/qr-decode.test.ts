// Decodes a real ticket-shaped QR code rendered by the same library the guest's ticket uses.
import { describe, expect, it } from "vitest";
import { decodeQr, decodeSize } from "@/components/host/qr-decode";
import { encodeTicketQr } from "@/lib/shared/signing";
import { qrMatrix } from "./qr-matrix";

/** Rasterises the QR matrix into RGBA pixels with a quiet zone, as a camera frame would show it. */
function qrPixels(value: string, scale = 4, quiet = 4): { data: Uint8ClampedArray; size: number } {
  const m = qrMatrix(value);
  const n = m.length;
  const size = (n + quiet * 2) * scale;
  const data = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (!m[y]![x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const i = (((y + quiet) * scale + dy) * size + (x + quiet) * scale + dx) * 4;
          data[i] = data[i + 1] = data[i + 2] = 0;
        }
      }
    }
  }
  return { data, size };
}

describe("decodeQr", () => {
  it("reads a ticket QR from camera-like pixels", () => {
    const ticket = encodeTicketQr({ e: "evt_01HZX3", t: "ABCDEFGHJK", h: `0x${"ab".repeat(32)}`, s: "s".repeat(86) });
    const { data, size } = qrPixels(ticket);
    expect(decodeQr(data, size, size)).toBe(ticket);
  });

  it("returns null for a blank frame or bad dimensions", () => {
    const blank = new Uint8ClampedArray(200 * 200 * 4).fill(255);
    expect(decodeQr(blank, 200, 200)).toBeNull();
    expect(decodeQr(blank, 0, 0)).toBeNull();
    expect(decodeQr(new Uint8ClampedArray(4), 10, 10)).toBeNull();
  });
});

describe("decodeSize", () => {
  it("scales the longer side down to 640 px and never up", () => {
    expect(decodeSize(1280, 720)).toEqual({ width: 640, height: 360 });
    expect(decodeSize(720, 1280)).toEqual({ width: 360, height: 640 });
    expect(decodeSize(320, 240)).toEqual({ width: 320, height: 240 });
    expect(decodeSize(0, 0)).toEqual({ width: 0, height: 0 });
  });
});
