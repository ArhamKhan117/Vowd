import type { Metadata } from "next";
import { AttendanceLogs } from "@/components/host/attendance-logs";

export const metadata: Metadata = { title: "Attendance log" };

export default async function HostLogPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { event } = await searchParams;
  return <AttendanceLogs initialEventId={typeof event === "string" ? event : null} />;
}
