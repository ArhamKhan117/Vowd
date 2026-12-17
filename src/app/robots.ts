// /robots.txt: crawlers and AI agents may read every public page and the public API; ticket, offer
// and door-scanner pages are private links (they carry secrets or tokens), and the host console
// needs a sign-in. The self check-in page for the demo events is public.
import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/client/network";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: ["/", "/door/self/", "/host/login"], disallow: ["/t/", "/door/", "/offers/", "/host/", "/admin", "/dev/", "/spike"] }],
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
