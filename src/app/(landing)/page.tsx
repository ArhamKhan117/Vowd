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

export const metadata: Metadata = {
  title: { absolute: "Vowd - held, not charged" },
};

// The landing page keeps its own art direction whatever theme the visitor picked: landing.css sets
// every colour on .landing. The network strip above it stays dark, like the hero below it.
export default function Home() {
  return (
    <div className="landing">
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
