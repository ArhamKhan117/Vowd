// /sitemap.xml: the public pages of this site. On testnet it includes the standing judge event, the
// showcase events and the judge event's signed attendance log.
import type { MetadataRoute } from "next";
import { SITE_URL, isMainnetSite } from "@/lib/client/network";
import { JUDGE_EVENT_SLUG } from "@/lib/shared/project-facts";

const SHOWCASE = ["demo-builders-meetup", "demo-payments-workshop"];

export default function sitemap(): MetadataRoute.Sitemap {
  const page = (path: string, priority: number): MetadataRoute.Sitemap[number] => ({ url: `${SITE_URL}${path}`, changeFrequency: "daily", priority });
  const pages = [page("/", 1), page("/how-it-runs", 0.8), page("/check", 0.5), page("/host/login", 0.5), page("/me", 0.3), page("/llms.txt", 0.6), page("/llms-full.txt", 0.6)];
  if (!isMainnetSite) {
    pages.push(page(`/e/${JUDGE_EVENT_SLUG}`, 0.9), page(`/log/${JUDGE_EVENT_SLUG}`, 0.7), page(`/door/self/${JUDGE_EVENT_SLUG}`, 0.6));
    for (const slug of SHOWCASE) pages.push(page(`/e/${slug}`, 0.7));
  }
  return pages;
}
