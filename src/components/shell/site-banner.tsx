// The network strip at the top of every page. Each shell renders it inside its own theme, so the
// landing page's strip stays dark whatever theme the visitor picked.
import { TestnetBanner } from "@/components/ui";
import { isMainnetSite } from "@/lib/client/network";

export function SiteBanner() {
  return (
    <aside aria-label="Network">
      <TestnetBanner sim={process.env.NEXT_PUBLIC_VOWD_FIBER_MODE === "sim"} mainnet={isMainnetSite} />
    </aside>
  );
}
