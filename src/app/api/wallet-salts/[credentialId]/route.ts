// GET /api/wallet-salts/[credentialId]: the salt that rebuilds this passkey's wallet.
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { getWalletSalt } from "@/lib/server/services/wallet-recovery";

export const GET = handle(async (req: Request, { params }: { params: Promise<{ credentialId: string }> }) =>
  json(getWalletSalt(getContext(), req, (await params).credentialId)),
);
