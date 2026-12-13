import type { Metadata } from "next";
import { EventDashboard } from "@/components/host/event-dashboard";

export const metadata: Metadata = { title: "Event dashboard" };

export default async function EventDashboardPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  return <EventDashboard eventId={id} justPublished={query.published === "1"} />;
}
