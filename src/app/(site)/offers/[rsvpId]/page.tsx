import type { Metadata } from "next";
import { OfferPage } from "@/components/guest/OfferPage";
import { PageFrame } from "@/components/guest/PageFrame";

export const metadata: Metadata = { title: "Claim your seat", referrer: "no-referrer" };

export default async function Page({ params }: { params: Promise<{ rsvpId: string }> }) {
  const { rsvpId } = await params;
  return (
    <PageFrame>
      <OfferPage rsvpId={rsvpId} />
    </PageFrame>
  );
}
