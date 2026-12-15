"use client";
// Shown only while this deployment has no email provider; it disappears once one is configured.
import Link from "next/link";
import { isMainnetSite } from "@/lib/client/network";
import { usePublicConfig } from "@/lib/client/public-config";

/** `number` continues the list above it (the item is its last entry). */
export function EmailDeliveryItem({ number }: { number: number }) {
  const cfg = usePublicConfig();
  if (cfg?.emailDelivery !== "dev_mailbox") return null;
  if (isMainnetSite) {
    return (
      <div className="mt-3.5 flex gap-3 border-t border-line pt-3.5">
        <ItemNumber n={number} />
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold text-ink">No email yet</h3>
          <p className="mt-0.5 text-[15px] leading-relaxed text-ink-2">
            Until an email provider is configured, invited hosts get their sign-in link from Vowd directly, and guests keep their ticket in the browser they reserved with.
          </p>
        </div>
      </div>
    );
  }
  return (
    <div className="mt-3.5 flex gap-3 border-t border-line pt-3.5">
      <ItemNumber n={number} />
      <div className="min-w-0">
        <h3 className="text-[15px] font-semibold text-ink">Email goes to a dev mailbox on this server</h3>
        <p className="mt-0.5 text-[15px] leading-relaxed text-ink-2">
          Until an email provider is configured, sign-in links and tickets appear in the{" "}
          <Link href="/dev/mailbox" className="font-medium text-accent underline underline-offset-2">
            dev mailbox
          </Link>
          , and demo host accounts sign in without email.
        </p>
      </div>
    </div>
  );
}

function ItemNumber({ n }: { n: number }) {
  return (
    <span aria-hidden="true" className="tabular mt-[3px] w-6 shrink-0 font-mono text-[12px] text-held">
      {String(n).padStart(2, "0")}
    </span>
  );
}
