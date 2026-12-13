import type { Metadata } from "next";
import { DoorScanner } from "@/components/host/door-scanner";

export const metadata: Metadata = { title: "Door scanner", robots: { index: false, follow: false }, referrer: "no-referrer" };

export default async function DoorPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return <DoorScanner token={token} />;
}
