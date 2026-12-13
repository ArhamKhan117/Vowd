import type { Metadata } from "next";
import { AttendanceLog } from "@/components/public/attendance-log";
import { PageFrame } from "@/components/guest/PageFrame";

export const metadata: Metadata = { title: "Signed attendance log" };

export default async function LogPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return (
    <PageFrame>
      <AttendanceLog slug={slug} />
    </PageFrame>
  );
}
