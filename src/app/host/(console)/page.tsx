import type { Metadata } from "next";
import { Overview } from "@/components/host/overview";

export const metadata: Metadata = { title: "Overview" };

export default function HostOverviewPage() {
  return <Overview />;
}
