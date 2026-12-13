// Labels for a bond paid in a stablecoin: Vowd's testnet stand-in says what it stands in for.
import { MockLabel } from "@/components/ui";
import { ASSETS, type AssetId } from "@/lib/shared/assets";

export function StablecoinLabel({ asset }: { asset?: AssetId | null }) {
  if (!asset || asset === "ckb") return null;
  const a = ASSETS[asset];
  if (a.standInFor) {
    return (
      <MockLabel>
        {a.symbol} is Vowd&apos;s test dollar, standing in for {ASSETS[a.standInFor].symbol}
      </MockLabel>
    );
  }
  if (!a.networks.includes("mainnet")) return <MockLabel>{a.symbol} on testnet</MockLabel>;
  return null;
}

/** True for a bond in a stablecoin, false for CKB (or no asset). */
export function isStablecoin(asset?: AssetId | null): boolean {
  return !!asset && asset !== "ckb";
}
