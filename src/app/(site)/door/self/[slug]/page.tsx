import type { Metadata } from "next";
import { SelfCheckin } from "@/components/public/self-checkin";
import { PageFrame } from "@/components/guest/PageFrame";

export const metadata: Metadata = { title: "Self check-in", robots: { index: false, follow: false } };

export default async function SelfCheckinPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return (
    <PageFrame>
      <SelfCheckin slug={slug} />
    </PageFrame>
  );
}
