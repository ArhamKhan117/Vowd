// QR decoding for the door scanner: one camera frame (RGBA pixels) in, the QR text out.
import jsQR from "jsqr";

/** Longest side of the frame we decode. Smaller is faster on old phones; tickets fill the frame. */
export const DECODE_MAX_SIDE = 640;

/** Size to draw a video frame at so the longer side is at most DECODE_MAX_SIDE. */
export function decodeSize(videoWidth: number, videoHeight: number): { width: number; height: number } {
  if (videoWidth <= 0 || videoHeight <= 0) return { width: 0, height: 0 };
  const scale = Math.min(1, DECODE_MAX_SIDE / Math.max(videoWidth, videoHeight));
  return { width: Math.round(videoWidth * scale), height: Math.round(videoHeight * scale) };
}

export function decodeQr(pixels: Uint8ClampedArray, width: number, height: number): string | null {
  if (width <= 0 || height <= 0 || pixels.length < width * height * 4) return null;
  // Ticket QRs are dark on light; skipping the inverted pass halves the work per frame.
  const found = jsQR(pixels, width, height, { inversionAttempts: "dontInvert" });
  return found && found.data ? found.data : null;
}
