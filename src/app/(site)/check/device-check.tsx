"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bracketed, Button, Notice, Panel, Steps, type StepState } from "@/components/ui";
import { startWithRetry } from "@/lib/client/fiber-start";
import { SITE_NETWORK } from "@/lib/client/network";

type Key = "isolation" | "passkey" | "node" | "hub";
interface Result {
  state: StepState;
  detail?: string;
}

const LABELS: Record<Key, string> = {
  isolation: "Page is cross-origin isolated (needed by the browser Fiber node)",
  passkey: "Passkey with the PRF extension (unlocks the wallet key)",
  node: "Browser Fiber node starts",
  hub: "Connects to Vowd's hub over WebSocket",
};

function randomKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

async function checkPasskeyPrf(): Promise<string> {
  if (!window.PublicKeyCredential) throw new Error("WebAuthn not available");
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: "Vowd device check" },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "device-check", displayName: "Vowd device check" },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      extensions: { prf: { eval: { first: salt } } } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("No credential created");
  const ext = cred.getClientExtensionResults() as { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } } };
  if (ext.prf?.results?.first) return "PRF output at registration";
  if (!ext.prf?.enabled) throw new Error("This authenticator does not support PRF");
  const got = (await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [{ type: "public-key", id: cred.rawId }],
      userVerification: "required",
      extensions: { prf: { eval: { first: salt } } } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;
  const res = got?.getClientExtensionResults() as { prf?: { results?: { first?: ArrayBuffer } } } | undefined;
  if (!res?.prf?.results?.first) throw new Error("PRF enabled but returned no secret");
  return "PRF output on sign-in";
}

type HubInfo = { multiaddr: string } | { error: string };

export default function DeviceCheck() {
  // One request for the hub address, started on load; the check awaits it, so a tap before it
  // returns (slow phone networks) still gets the address instead of reporting it unavailable.
  const hubInfo = useRef<Promise<HubInfo> | null>(null);
  const loadHubInfo = useCallback((): Promise<HubInfo> => {
    hubInfo.current ??= fetch("/api/hub-info")
      .then(async (r): Promise<HubInfo> => (r.ok ? { multiaddr: ((await r.json()) as { multiaddr: string }).multiaddr } : { error: `Hub info: HTTP ${r.status}` }))
      .catch((): HubInfo => ({ error: "Could not reach Vowd's server" }));
    return hubInfo.current;
  }, []);
  useEffect(() => {
    void loadHubInfo();
  }, [loadHubInfo]);
  const [results, setResults] = useState<Record<Key, Result>>({
    isolation: { state: "pending" },
    passkey: { state: "pending" },
    node: { state: "pending" },
    hub: { state: "pending" },
  });
  const [running, setRunning] = useState(false);
  const [summary, setSummary] = useState<string | null>(null);
  const set = (k: Key, r: Result) => setResults((prev) => ({ ...prev, [k]: r }));

  const run = useCallback(async () => {
    setRunning(true);
    setSummary(null);
    const out: Record<Key, boolean> = { isolation: false, passkey: false, node: false, hub: false };
    const iso = window.crossOriginIsolated && typeof SharedArrayBuffer !== "undefined";
    set("isolation", { state: iso ? "done" : "error", detail: iso ? "crossOriginIsolated" : "Not isolated: SharedArrayBuffer unavailable" });
    out.isolation = iso;

    set("passkey", { state: "active", detail: "Confirm the passkey prompt" });
    try {
      const how = await checkPasskeyPrf();
      set("passkey", { state: "done", detail: how });
      out.passkey = true;
    } catch (e) {
      set("passkey", { state: "error", detail: e instanceof Error ? e.message : String(e) });
    }

    const hub = await loadHubInfo();
    const hubMultiaddr = "multiaddr" in hub ? hub.multiaddr : null;
    if (iso) {
      set("node", { state: "active" });
      const t0 = performance.now();
      try {
        const { Fiber } = await import("@nervosnetwork/fiber-js");
        const { parseDocument } = await import("yaml");
        const doc = parseDocument(new Fiber().getDefaultConfig(SITE_NETWORK.network, SITE_NETWORK.defaultCkbRpcUrl), { schema: "failsafe" });
        doc.setIn(["fiber", "listening_addr"], "/ip4/127.0.0.1/tcp/8228");
        doc.setIn(["fiber", "bootnode_addrs"], hubMultiaddr ? [hubMultiaddr] : []);
        doc.setIn(["fiber", "announce_listening_addr"], "false");
        const fiber = await startWithRetry(
          () => new Fiber(),
          (node) => node.start(doc.toString({ lineWidth: 0 }), randomKey(), randomKey(), undefined, "error", `/device-check-${Date.now()}`),
        );
        set("node", { state: "done", detail: `Started in ${Math.round(performance.now() - t0)} ms` });
        out.node = true;
        if (hubMultiaddr) {
          set("hub", { state: "active" });
          const t1 = performance.now();
          await fiber.invokeCommand("connect_peer", [{ address: hubMultiaddr }]);
          let peers = 0;
          for (let i = 0; i < 20 && peers === 0; i++) {
            await new Promise((r) => setTimeout(r, 500));
            const res = (await fiber.invokeCommand("list_peers", [])) as { peers: unknown[] };
            peers = res.peers.length;
          }
          set("hub", peers > 0 ? { state: "done", detail: `Connected in ${Math.round(performance.now() - t1)} ms` } : { state: "error", detail: "No peer after 10 s" });
          out.hub = peers > 0;
        } else {
          set("hub", { state: "error", detail: "error" in hub ? hub.error : "Hub address unavailable" });
        }
        await fiber.stop().catch(() => undefined);
      } catch (e) {
        set("node", { state: "error", detail: e instanceof Error ? e.message : String(e) });
      }
    } else {
      set("node", { state: "error", detail: "Skipped: page not isolated" });
      set("hub", { state: "error", detail: "Skipped" });
    }
    const ua = navigator.userAgent;
    const browser = /CriOS|Chrome/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "Other";
    const platform = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "macOS" : "Other";
    setSummary(
      `${platform} ${browser}: isolated ${out.isolation ? "yes" : "NO"}, passkey PRF ${out.passkey ? "yes" : "NO"}, node ${out.node ? "yes" : "NO"}, hub ${out.hub ? "yes" : "NO"}`,
    );
    setRunning(false);
  }, [loadHubInfo]);

  return (
    <div className="mx-auto flex max-w-xl flex-col gap-5">
      <div>
        <Bracketed className="text-accent">This browser</Bracketed>
        <h1 className="mt-2 text-[30px] font-semibold tracking-tight text-ink sm:text-[36px]">Device check</h1>
        <p className="mt-2 text-[15.5px] leading-relaxed text-ink-2">Checks whether this browser can run a Vowd wallet. Nothing is reserved and no money moves.</p>
      </div>
      <Panel title="Checks" aside={<span className="tabular font-mono text-[12px] text-ink-3">{Object.values(results).filter((r) => r.state === "done").length} / 4</span>}>
        <Steps steps={(Object.keys(LABELS) as Key[]).map((k) => ({ label: LABELS[k], state: results[k].state, detail: results[k].detail }))} />
        <Button className="mt-6 w-full" size="lg" onClick={() => void run()} loading={running} data-testid="run-check">
          {summary ? "Run again" : "Run the check"}
        </Button>
      </Panel>
      {summary && (
        <Notice tone={summary.includes("NO") ? "warn" : "success"} title="Result to report">
          <span data-testid="summary" className="font-mono text-[13px]">{summary}</span>
        </Notice>
      )}
    </div>
  );
}
