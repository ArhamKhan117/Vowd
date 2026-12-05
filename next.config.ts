import type { NextConfig } from "next";

// COOP/COEP make the page cross-origin isolated, which fiber-js needs for SharedArrayBuffer.
const securityHeaders = [
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Cross-Origin-Embedder-Policy", value: "require-corp" },
  { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  {
    key: "Permissions-Policy",
    value: "camera=(self), publickey-credentials-create=(self), publickey-credentials-get=(self), microphone=(), geolocation=()",
  },
];

const nextConfig: NextConfig = {
  // Lets several dev servers run from one checkout (each with its own NEXT_DIST_DIR).
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  poweredByHeader: false,
  reactStrictMode: true,
  serverExternalPackages: ["better-sqlite3"],
  // Pages know which network their site serves (each network is its own deployment).
  env: {
    NEXT_PUBLIC_VOWD_FIBER_MODE: process.env.FIBER_MODE ?? "testnet",
    // The other network's site, for the switcher in the header ("testnet=https://...,mainnet=https://...").
    NEXT_PUBLIC_VOWD_NETWORK_LINKS: process.env.VOWD_NETWORK_LINKS ?? "",
  },
  // Split deployment (pages on Vercel, API and worker on the backend server): the browser keeps
  // one origin, which passkeys, cookies and the browser wallet's storage are bound to.
  async rewrites() {
    const backend = process.env.VOWD_BACKEND_ORIGIN?.replace(/\/$/, "");
    if (!backend) return [];
    return {
      beforeFiles: [
        { source: "/api/:path*", destination: `${backend}/api/:path*` },
        { source: "/auth/:path*", destination: `${backend}/auth/:path*` },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
  // The explainer page's earlier address keeps working.
  async redirects() {
    return [
      { source: "/mocked", destination: "/how-it-runs", permanent: true },
      // The receiving node setup moved into the host console's settings page.
      { source: "/host/node", destination: "/host/settings", permanent: true },
    ];
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
