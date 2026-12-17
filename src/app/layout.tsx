import type { Metadata, Viewport } from "next";
import { Instrument_Serif, Inter, JetBrains_Mono } from "next/font/google";
import { THEME_SCRIPT } from "@/components/shell/theme";
import { SITE_URL, isMainnetSite } from "@/lib/client/network";
import "./globals.css";

const inter = Inter({ subsets: ["latin"], axes: ["opsz"], variable: "--font-inter", display: "swap" });
const mono = JetBrains_Mono({ subsets: ["latin"], variable: "--font-mono-face", display: "swap" });
const serif = Instrument_Serif({ subsets: ["latin"], weight: "400", style: ["normal", "italic"], variable: "--font-serif-face", display: "swap" });

const DESCRIPTION =
  "Refundable RSVP bonds for free events on the Fiber Network (CKB). Reserve a seat with a small hold from a passkey wallet in your browser; it is released the moment you are checked in.";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: "Vowd - held, not charged", template: "%s · Vowd" },
  description: DESCRIPTION,
  applicationName: "Vowd",
  keywords: ["Fiber Network", "CKB", "Nervos", "RSVP", "hold invoice", "refundable bond", "events", "no-show", "passkey wallet"],
  openGraph: {
    type: "website",
    siteName: "Vowd",
    title: isMainnetSite ? "Vowd on mainnet - held, not charged" : "Vowd - held, not charged",
    description: DESCRIPTION,
    url: "/",
    images: [{ url: "/og.png", width: 1200, height: 630, alt: "Vowd: held, not charged. Refundable RSVP bonds on the Fiber Network." }],
  },
  twitter: { card: "summary_large_image", title: "Vowd - held, not charged", description: DESCRIPTION, images: ["/og.png"] },
  alternates: { types: { "text/plain": "/llms.txt" } },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#07080a" },
    { media: "(prefers-color-scheme: light)", color: "#f4f3ef" },
  ],
};

// The theme (dark by default) is set before the first paint by THEME_SCRIPT; see components/shell/theme.tsx.
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" data-theme="dark" className={`${inter.variable} ${mono.variable} ${serif.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="min-h-dvh">
        <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-accent focus:px-3 focus:py-2 focus:text-on-accent">
          Skip to content
        </a>
        {children}
      </body>
    </html>
  );
}
