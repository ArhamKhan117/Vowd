import type { Metadata } from "next";
import { DevMailbox } from "@/components/public/dev-mailbox";
import { PageFrame } from "@/components/guest/PageFrame";

export const metadata: Metadata = { title: "Dev mailbox", robots: { index: false, follow: false } };

export default function DevMailboxPage() {
  return (
    <PageFrame>
      <DevMailbox />
    </PageFrame>
  );
}
