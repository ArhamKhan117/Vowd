import type { Metadata } from "next";
import { EventsList } from "@/components/host/events-list";

export const metadata: Metadata = { title: "Events" };

export default function HostEventsPage() {
  return <EventsList />;
}
