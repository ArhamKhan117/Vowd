import type { Metadata } from "next";
import DeviceCheck from "./device-check";

export const metadata: Metadata = { title: "Device check" };

// Phone and browser readiness check: cross-origin isolation, passkey PRF, browser Fiber node
// boot and a WebSocket connection to Vowd's hub. Creates no RSVP and moves no funds.
export default function CheckPage() {
  return <DeviceCheck />;
}
