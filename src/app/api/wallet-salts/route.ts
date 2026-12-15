// POST /api/wallet-salts: a passkey wallet backs up its (non-secret) key salt for recovery.
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { saveWalletSalt } from "@/lib/server/services/wallet-recovery";

export const POST = handle(async (req: Request) => json(await saveWalletSalt(getContext(), req)));
