import type { Metadata } from "next";
import { MyRsvps } from "@/components/guest/MyRsvps";
import { PageFrame } from "@/components/guest/PageFrame";

export const metadata: Metadata = { title: "My RSVPs", referrer: "no-referrer", robots: { index: false, follow: false } };

// Every ticket this browser holds, read from its own storage. Rendered in the browser only.
export default function MyRsvpsPage() {
  return (
    <PageFrame>
      <MyRsvps />
    </PageFrame>
  );
}
