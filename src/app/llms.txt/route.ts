// GET /llms.txt: a map of Vowd for language models and AI reviewers (llmstxt.org), built per network.
import { SITE_NETWORK, SITE_URL } from "@/lib/client/network";
import { llmsText } from "@/lib/shared/llms";

export const dynamic = "force-static";

export function GET(): Response {
  return new Response(llmsText(SITE_NETWORK.network, SITE_URL), { headers: { "content-type": "text/plain; charset=utf-8" } });
}
