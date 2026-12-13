// GET /api/dev/mailbox: the latest 50 emails while email is mocked (MAIL_PROVIDER=dev).
import { getContext } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { devMailboxEnabled, listMailbox } from "@/lib/server/services/mail";

export const GET = handle(async () => {
  const ctx = getContext();
  if (!devMailboxEnabled(ctx.config)) throw new HttpError(404, "not_found", "Not found");
  return json(listMailbox(ctx, 50));
});
