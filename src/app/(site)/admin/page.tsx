import type { Metadata } from "next";
import { AdminConsole } from "@/components/host/admin-console";

export const metadata: Metadata = { title: "Operations", robots: { index: false, follow: false } };

export default function AdminPage() {
  return <AdminConsole />;
}
