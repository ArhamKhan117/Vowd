import type { Metadata } from "next";
import { EventPage } from "@/components/guest/EventPage";
import { eventTitle } from "./event-title";
import { PageFrame } from "@/components/guest/PageFrame";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const read = await eventTitle(slug);
  if (!read.found) return { title: "Event not found", robots: { index: false, follow: false } };
  return { title: read.title ?? "Event" };
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return (
    <PageFrame>
      <EventPage slug={slug} />
    </PageFrame>
  );
}
