// The promise shown on every guest screen.
import { cx } from "@/components/ui";
import { ShieldIcon } from "./icons";

export function HeldNotCharged({ className }: { className?: string }) {
  return (
    <p className={cx("flex items-start gap-2 text-[14px] leading-snug text-released", className)}>
      <ShieldIcon className="mt-px h-[18px] w-[18px] shrink-0" />
      <span>
        <span className="font-semibold">Held, not charged.</span> Show up and nothing leaves your wallet.
      </span>
    </p>
  );
}
