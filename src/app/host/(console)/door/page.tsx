import type { Metadata } from "next";
import { DoorCheck } from "@/components/host/door-check";

export const metadata: Metadata = { title: "Door check" };

export default async function HostDoorPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { event } = await searchParams;
  return <DoorCheck initialEventId={typeof event === "string" ? event : null} />;
}
