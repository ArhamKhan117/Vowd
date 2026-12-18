import type { Metadata } from "next";
import { CallToAction } from "@/components/landing/cta";
import { Events } from "@/components/landing/events";
import { Guests } from "@/components/landing/guests";
import { Hero } from "@/components/landing/hero";
import { Hosts } from "@/components/landing/hosts";
import { LiveDataProvider } from "@/components/landing/live-data";
import { HowItWorks, Problem } from "@/components/landing/sections";
import { Verify } from "@/components/landing/verify";
import { SiteBanner } from "@/components/shell/site-banner";
import { SiteFooter } from "@/components/shell/site-chrome";
import "@/components/landing/landing.css";
import { SITE_URL } from "@/lib/client/network";
import { PROJECT_NAME, REPO_URL, SITE_URLS, SUMMARY, TAGLINE, X_URL } from "@/lib/shared/project-facts";

export const metadata: Metadata = {
  title: { absolute: "Vowd - held, not charged" },
  alternates: { canonical: "/" },
};

// Structured data for search engines and AI agents: what Vowd is, where it runs and its source.
const STRUCTURED_DATA = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: PROJECT_NAME,
  alternateName: TAGLINE,
  description: SUMMARY,
  applicationCategory: "FinanceApplication",
  operatingSystem: "Web (desktop Chrome recommended for the guest wallet)",
  url: SITE_URL,
  sameAs: [REPO_URL, X_URL, SITE_URLS.testnet, SITE_URLS.mainnet],
  codeRepository: REPO_URL,
  license: "https://opensource.org/licenses/MIT",
  offers: { "@type": "Offer", price: "0", priceCurrency: "USD", description: "Free for guests: a refundable hold, released at check-in." },
  isAccessibleForFree: true,
};

// The landing page keeps its own art direction whatever theme the visitor picked: landing.css sets
// every colour on .landing. The network strip above it stays dark, like the hero below it.
export default function Home() {
  return (
    <div className="landing">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(STRUCTURED_DATA) }} />
      <div data-theme="dark" className="landing-strip">
        <SiteBanner />
      </div>
      <LiveDataProvider>
        <Hero />
        <main id="main">
          <Problem />
          <HowItWorks />
          <Guests />
          <Verify />
          <Hosts />
          <Events />
          <CallToAction />
        </main>
      </LiveDataProvider>
      <SiteFooter surface="landing" />
    </div>
  );
}
