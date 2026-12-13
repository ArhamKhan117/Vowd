import type { Metadata } from "next";
import { OnlineCode } from "@/components/host/online-code";

export const metadata: Metadata = { title: "Online check-in code" };

export default async function OnlineCodePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <OnlineCode eventId={id} />;
}
