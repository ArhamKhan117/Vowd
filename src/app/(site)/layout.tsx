import { SiteBanner } from "@/components/shell/site-banner";
import { SiteFooter, SiteHeader } from "@/components/shell/site-chrome";

// Every public page except the landing page: header, page column, footer.
export default function SiteLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col">
      <SiteBanner />
      <SiteHeader />
      <main id="main" className="mx-auto w-full max-w-5xl flex-1 px-4 pb-16 pt-6 sm:px-6 sm:pt-10">
        {children}
      </main>
      <SiteFooter />
    </div>
  );
}
