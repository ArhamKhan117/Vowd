import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

const config = [
  ...nextCoreWebVitals,
  ...nextTypescript,
  {
    ignores: [".next/**", ".next-*/**", "node_modules/**", ".fiber/**", "data/**", "next-env.d.ts", "test-results/**", "playwright-report/**"],
  },
  {
    // Browser code must never import server modules (secrets, database, node tokens).
    files: ["src/components/**/*.{ts,tsx}", "src/lib/client/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ group: ["@/lib/server/*", "**/lib/server/**"], message: "Server-only module" }] }],
    },
  },
  {
    // The landing page and the public footer show pictures that are already sized and compressed
    // (public/landing/*.webp, with srcset); next/image would only re-encode them.
    files: ["src/components/landing/**/*.{ts,tsx}", "src/components/shell/site-chrome.tsx"],
    rules: { "@next/next/no-img-element": "off" },
  },
];

export default config;
