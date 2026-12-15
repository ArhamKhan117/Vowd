// The last band before the footer: try Vowd as a guest and as a host. On testnet it carries the judge
// path (the standing judge event and its self check-in page); mainnet events are invite only.
import Link from "next/link";
import { JudgePath } from "@/components/public/judge-path";
import { SITE_LINKS, isMainnetSite } from "@/lib/client/network";

const testnetUrl = SITE_LINKS.find((l) => l.network === "testnet")?.url ?? null;

export function CallToAction() {
  return (
    <section className="cta" id="try" aria-labelledby="cta-title">
      <img
        className="cta-bg"
        src="/landing/snow-1600.webp"
        srcSet="/landing/snow-900.webp 900w, /landing/snow-1600.webp 1600w"
        sizes="100vw"
        alt=""
        loading="lazy"
        decoding="async"
      />
      <div className="cta-inner">
        <p className="mono cta-kicker">[07 / Try it]</p>
        {isMainnetSite ? (
          <>
            <h2 id="cta-title" className="cta-title">
              Join an event on mainnet.
            </h2>
            <p className="cta-lead">
              Mainnet events are invite only while Vowd grows: open one from its invite link to reserve. Vowd sponsors the bond, so you never buy anything.
            </p>
            <div className="cta-actions">
              <Link className="l-btn l-btn-light" href="/host">
                Host console
              </Link>
              {testnetUrl ? (
                <a className="l-btn l-btn-ghost-light" href={`${testnetUrl}/#try`}>
                  Try it on testnet
                </a>
              ) : (
                <Link className="l-btn l-btn-ghost-light" href="/how-it-runs">
                  How it runs
                </Link>
              )}
            </div>
          </>
        ) : (
          <>
            <h2 id="cta-title" className="cta-title">
              Run an event on testnet.
            </h2>
            <p className="cta-lead">
              Reserve a seat at the judge event and check yourself in, then run an event of your own as a host. The guest wallet runs best in desktop Chrome; hosts and the door
              scanner work on any phone.
            </p>
            <div className="cta-actions">
              <Link className="l-btn l-btn-light" href="/host">
                Host console
              </Link>
              <Link className="l-btn l-btn-ghost-light" href="/check">
                Check this browser
              </Link>
            </div>
            <div className="cta-path" data-theme="dark">
              <JudgePath />
            </div>
          </>
        )}
      </div>
    </section>
  );
}
