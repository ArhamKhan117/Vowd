import type { Metadata } from "next";
import { HostSettings } from "@/components/host/settings";

export const metadata: Metadata = { title: "Settings" };

export default function HostSettingsPage() {
  return <HostSettings />;
}
