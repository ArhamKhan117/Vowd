import type { Metadata } from "next";
import { HoldPage } from "@/components/guest/HoldPage";
import { PageFrame } from "@/components/guest/PageFrame";

export const metadata: Metadata = { title: "Hold your seat" };

export default async function Page({ params }: { params: Promise<{ slug: string; rsvpId: string }> }) {
  const { slug, rsvpId } = await params;
  return (
    <PageFrame>
      <HoldPage slug={slug} rsvpId={rsvpId} />
    </PageFrame>
  );
}
