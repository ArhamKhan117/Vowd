import type { Metadata } from "next";
import { HostLogin } from "@/components/host/host-login";

export const metadata: Metadata = { title: "Host sign in" };

export default async function HostLoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { error } = await searchParams;
  return <HostLogin error={typeof error === "string" ? error : null} />;
}
