// GET /llms-full.txt: /llms.txt followed by the README, the security notes and the host guide, read
// from the repository when the site is built, so a model can read everything in one request.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SITE_NETWORK, SITE_URL } from "@/lib/client/network";
import { llmsText } from "@/lib/shared/llms";

export const dynamic = "force-static";

const DOCS = ["README.md", "SECURITY.md", "docs/hosts.md"];

export function GET(): Response {
  const parts = [llmsText(SITE_NETWORK.network, SITE_URL)];
  for (const doc of DOCS) {
    try {
      parts.push(`\n---\n\n# File: ${doc}\n\n${readFileSync(join(process.cwd(), doc), "utf8")}`);
    } catch {
      // A missing file is skipped rather than failing the page.
    }
  }
  return new Response(parts.join("\n"), { headers: { "content-type": "text/plain; charset=utf-8" } });
}
