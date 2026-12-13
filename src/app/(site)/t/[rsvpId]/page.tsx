import type { Metadata } from "next";
import { TicketPage } from "@/components/guest/TicketPage";
import { PageFrame } from "@/components/guest/PageFrame";

export const metadata: Metadata = { title: "Your ticket", referrer: "no-referrer" };

export default async function Page({ params }: { params: Promise<{ rsvpId: string }> }) {
  const { rsvpId } = await params;
  return (
    <PageFrame>
      <TicketPage rsvpId={rsvpId} />
    </PageFrame>
  );
}
