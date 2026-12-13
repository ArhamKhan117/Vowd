"use client";
// H6: the door scanner, built for a phone held at the door (iOS Safari and Android Chrome).
// The camera feeds a canvas a few times a second, jsQR reads the ticket, and the server checks
// the guest's signature and releases the hold. Scans that cannot reach the server wait in a
// local queue and are retried, so a patchy venue connection never loses a check-in.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import "@/components/shell/console.css";
import { Chip, cx } from "@/components/ui";
import type { DoorGuestDto } from "@/lib/shared/api";
import { ApiClientError, doorApi, type DoorInfoDto, type ScanResult } from "./api";
import { ErrorBlock, LoadingBlock } from "./blocks";
import { Icon } from "./icon";
import { ScanQueue, describeScan, looksLikeTicket, shouldRetryScan, type KeyValueStore, type ScanCard } from "./door-logic";
import { decodeQr, decodeSize } from "./qr-decode";
import { ticketStatusLabel } from "./status";
import { formatClock } from "./time";
import { useResource } from "./use-resource";

type CameraState = "starting" | "scanning" | "denied" | "unavailable" | "no_camera" | "error" | "stopped";

const FRAME_INTERVAL_MS = 125; // about 8 frames a second
const RESULT_PAUSE_MS = 2_000;
const SAME_CODE_IGNORE_MS = 6_000;
const RETRY_MS = 5_000;

interface Shown extends ScanCard {
  key: number;
  at: number;
  queued?: boolean;
}

export function DoorScanner({ token }: { token: string }) {
  const info = useResource(`door:${token}`, (signal) => doorApi.info(token, signal));
  let body: ReactNode;
  if (info.status === "error" && !info.data) {
    const gone = info.error.status === 404 || info.error.status === 403;
    body = (
      <>
        <DoorHead eyebrow="Door check" title="Door check" />
        <ErrorBlock title={gone ? "This door link does not work" : "Could not open the door scanner"} error={info.error} onRetry={gone ? undefined : info.refresh} />
        {gone && <p className="small muted mt-3">Ask the host for a new door link. Links can be revoked from the event dashboard.</p>}
      </>
    );
  } else if (!info.data) {
    body = (
      <>
        <DoorHead eyebrow="Door check" title="Door check" />
        <LoadingBlock label="Opening the door scanner" />
      </>
    );
  } else {
    body = <Scanner token={token} info={info.data} infoFailed={info.status === "error"} refreshInfo={info.refresh} />;
  }
  return (
    <div className="vc">
      <div className="wrap mx-auto max-w-[560px]">{body}</div>
    </div>
  );
}

function DoorHead({ eyebrow, title, aside, children }: { eyebrow: string; title: string; aside?: ReactNode; children?: ReactNode }) {
  return (
    <header className="page-head mb-5">
      <div className="row">
        <span className="eyebrow">{eyebrow}</span>
        <span className="spacer" />
        {aside}
      </div>
      <h1 className="break-words">{title}</h1>
      {children}
    </header>
  );
}

/** Whether the browser reports a network connection; follows the online and offline events. */
function subscribeOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

function useOnline(): boolean {
  return useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine,
    () => true,
  );
}

function Scanner({ token, info, infoFailed, refreshInfo }: { token: string; info: DoorInfoDto; infoFailed: boolean; refreshInfo: () => void }) {
  const tz = info.event.timezone;
  // The queue lives in localStorage so scans survive a reload or a dead battery swap.
  const scanQueue = useMemo(() => new ScanQueue(browserStore(), token), [token]);
  const queue = useCallback(() => scanQueue, [scanQueue]);
  const [card, setCard] = useState<Shown | null>(null);
  const [recent, setRecent] = useState<Shown[]>([]);
  const [queued, setQueued] = useState(() => scanQueue.list().length);
  const [sending, setSending] = useState(false);
  const [resting, setResting] = useState(false);
  const pausedUntil = useRef(0);
  const restTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCode = useRef<{ raw: string; at: number } | null>(null);
  const keyRef = useRef(0);

  useEffect(
    () => () => {
      if (restTimer.current) clearTimeout(restTimer.current);
    },
    [],
  );

  const show = useCallback((c: ScanCard, opts: { queued?: boolean } = {}) => {
    const shown: Shown = { ...c, key: ++keyRef.current, at: Date.now(), queued: opts.queued };
    setCard(shown);
    setRecent((r) => [shown, ...r].slice(0, 6));
    pausedUntil.current = Date.now() + RESULT_PAUSE_MS;
    setResting(true);
    if (restTimer.current) clearTimeout(restTimer.current);
    restTimer.current = setTimeout(() => setResting(false), RESULT_PAUSE_MS);
    if (typeof navigator !== "undefined" && "vibrate" in navigator) {
      try {
        navigator.vibrate(c.tone === "success" ? 60 : c.tone === "warn" ? [60, 60, 60] : [120, 80, 120]);
      } catch {
        // Some browsers throw without a user gesture; the card is the real signal.
      }
    }
  }, []);

  const onResult = useCallback(
    (r: ScanResult) => {
      show(describeScan(r, tz));
      if (r.result === "checked_in" || r.result === "admitted_late" || r.result === "duplicate") refreshInfo();
    },
    [show, tz, refreshInfo],
  );

  const submitScan = useCallback(
    (raw: string) => {
      if (!looksLikeTicket(raw)) {
        show({ tone: "error", title: "Not a Vowd ticket", name: null, ticketId: null, detail: "This QR code is not a Vowd ticket. Ask the guest to open their ticket page.", paymentHash: null });
        return;
      }
      setSending(true);
      doorApi.scan(token, raw).then(
        (r) => {
          setSending(false);
          onResult(r);
        },
        (err: unknown) => {
          setSending(false);
          if (err instanceof ApiClientError && shouldRetryScan(err.status)) {
            const n = queue().enqueue(raw, Date.now());
            setQueued(n);
            const offline = err.isNetwork;
            show(
              {
                tone: "warn",
                title: offline ? "Saved, will send when back online" : "Saved, will retry",
                name: null,
                ticketId: null,
                detail: offline ? "No connection right now. Let the guest in; this scan is sent automatically." : "Vowd is busy right now. Let the guest in; this scan is sent again automatically.",
                paymentHash: null,
              },
              { queued: true },
            );
            return;
          }
          show({ tone: "error", title: "Could not check in", name: null, ticketId: null, detail: err instanceof Error ? err.message : "Please try again.", paymentHash: null });
        },
      );
    },
    [token, show, onResult, queue],
  );

  const onDecoded = useCallback(
    (raw: string) => {
      const now = Date.now();
      if (now < pausedUntil.current) return;
      const last = lastCode.current;
      if (last && last.raw === raw && now - last.at < SAME_CODE_IGNORE_MS) return;
      lastCode.current = { raw, at: now };
      pausedUntil.current = now + RESULT_PAUSE_MS;
      submitScan(raw);
    },
    [submitScan],
  );

  // Retry queued scans every few seconds and as soon as the connection comes back.
  const flushing = useRef(false);
  const flush = useCallback(async () => {
    if (flushing.current) return;
    const q = queue();
    const items = q.list();
    if (items.length === 0) return;
    flushing.current = true;
    try {
      for (const item of items) {
        try {
          const r = await doorApi.scan(token, item.qr);
          setQueued(q.remove(item.id));
          onResult(r);
        } catch (err) {
          if (err instanceof ApiClientError && shouldRetryScan(err.status)) {
            q.bumpAttempt(item.id);
            break;
          }
          // A definite refusal (for example a revoked door link): sending again cannot help.
          setQueued(q.remove(item.id));
          show({ tone: "error", title: "A waiting scan was refused", name: null, ticketId: null, detail: err instanceof Error ? err.message : null, paymentHash: null });
        }
      }
    } finally {
      flushing.current = false;
    }
  }, [queue, token, onResult, show]);

  useEffect(() => {
    if (queued === 0) return;
    const t = setInterval(() => void flush(), RETRY_MS);
    const onOnline = () => void flush();
    window.addEventListener("online", onOnline);
    return () => {
      clearInterval(t);
      window.removeEventListener("online", onOnline);
    };
  }, [queued, flush]);

  // Counts drift as other doors check people in; keep them fresh.
  useEffect(() => {
    const t = setInterval(refreshInfo, 20_000);
    return () => clearInterval(t);
  }, [refreshInfo]);

  const online = useOnline();
  const offline = !online || infoFailed;
  const counts = [
    { label: "Held", value: info.counts.held, color: "var(--warn)" },
    { label: "Checked in", value: info.counts.checkedIn, color: "var(--ok)" },
    { label: "Late", value: info.counts.admittedLate ?? 0, color: "var(--bad)" },
  ];

  return (
    <div className="flex flex-col gap-4">
      <DoorHead
        eyebrow={`${info.doorLabel} · door scanner`}
        title={info.event.title}
        aside={
          offline || queued > 0 ? (
            <span className="status-dot warn">
              <i /> {offline ? "No connection" : "Reconnecting"}
            </span>
          ) : (
            <span className="status-dot ok">
              <i className="live-dot" /> Connected
            </span>
          )
        }
      >
        {info.event.status === "cancelled" && (
          <div className="row">
            <span className="pill tone-bad">Event cancelled</span>
          </div>
        )}
      </DoorHead>

      <dl aria-live="polite" className="stats -mt-1 grid-cols-3">
        {counts.map((c) => (
          <div key={c.label} className="stat gap-0.5 px-3.5 py-2.5">
            <dt className="label">{c.label}</dt>
            <dd className="value text-[20px]" style={c.value > 0 ? { color: c.color } : undefined}>
              {c.value}
            </dd>
          </div>
        ))}
      </dl>

      {info.doorsCloseAt != null && (
        <div className="notice neutral">
          <Icon name="clock" />
          <div className="notice-body">
            <span>
              <b className="text-[var(--ink)]">Doors close at {formatClock(info.doorsCloseAt, info.event.timezone)}.</b> Guests who arrive later are let in, but their hold is kept, per the host&apos;s
              rule.
            </span>
          </div>
        </div>
      )}

      {queued > 0 && (
        <div role="status" className="notice warn items-center">
          <Icon name="alert" />
          <div className="notice-body flex-1">
            <span className="notice-title">{queued === 1 ? "1 scan waiting for connection" : `${queued} scans waiting for connection`}</span>
          </div>
          <button type="button" className="btn btn-secondary min-h-11 shrink-0" onClick={() => void flush()}>
            <Icon name="refresh" /> Retry now
          </button>
        </div>
      )}

      <Camera onDecoded={onDecoded} paused={resting} sending={sending} />

      {/* Stays in the page while empty (a live region must exist before it speaks); the negative
          margin cancels its share of the gap so the column spacing stays even. */}
      <div aria-live="assertive" aria-atomic="true" className="empty:-mt-4">
        {card && <ResultCard card={card} tz={tz} onDismiss={() => setCard(null)} />}
      </div>

      <NameSearch token={token} tz={tz} onResult={onResult} onNetworkError={(m) => show({ tone: "error", title: "No connection", name: null, ticketId: null, detail: m, paymentHash: null })} />

      {recent.length > 1 && (
        <section aria-labelledby="recent-scans" className="ov-panel">
          <div className="panel-head">
            <h2 id="recent-scans" className="panel-title">
              Recent
            </h2>
          </div>
          <ul className="grid">
            {recent.slice(1).map((r) => (
              <li key={r.key} className="flex items-center justify-between gap-3 border-t border-[var(--line-2)] px-[18px] py-2.5 text-[14px] first:border-t-0">
                <span className="flex min-w-0 items-center gap-2.5">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: TONE_VAR[r.tone] }} aria-hidden="true" />
                  <span className="truncate">{r.name ?? r.title}</span>
                </span>
                <span className="mono shrink-0 text-[12px] text-[var(--muted)]">{formatClock(r.at, tz)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <p className="tiny muted text-center">This link checks guests in for this event only. It cannot see emails or move money.</p>
    </div>
  );
}

const TONE_VAR = { success: "var(--ok)", warn: "var(--warn)", error: "var(--bad)" } as const;
const RESULT_CLASS = { success: "ok", warn: "warn", error: "bad" } as const;

function ResultCard({ card, tz, onDismiss }: { card: Shown; tz: string; onDismiss: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  // Bring each new verdict into view with the least scrolling, so the camera mostly stays put.
  useEffect(() => {
    ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [card.key]);
  return (
    <div ref={ref} key={card.key} className="scroll-mt-4 scroll-mb-4">
      <div className={cx("result px-5 py-6", RESULT_CLASS[card.tone])}>
        <Icon name={card.tone === "success" ? "check" : card.tone === "warn" ? "alert" : "x"} />
        <p className={cx("headline", card.title.length > 28 && "text-[22px]")}>{card.title}</p>
        {card.name && <p className="sub break-words text-[22px] font-[580]">{card.name}</p>}
        {card.ticketId && <p className="font-mono text-[13px] opacity-85">Ticket {card.ticketId}</p>}
        {card.detail && <p className="max-w-[460px] text-[14.5px] leading-snug opacity-90">{card.detail}</p>}
        {card.paymentHash && <ResultHash value={card.paymentHash} />}
        <p className="mono text-[12px] opacity-75">{formatClock(card.at, tz)}</p>
      </div>
      <div className="row mt-2 justify-center">
        <button type="button" onClick={onDismiss} className="btn btn-ghost btn-sm min-h-11" aria-label="Dismiss result">
          Close
        </button>
      </div>
    </div>
  );
}

/** The payment hash on a verdict, shortened, with a copy button that reads on the solid colours. */
function ResultHash({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  const short = value.length > 17 ? `${value.slice(0, 8)}...${value.slice(-6)}` : value;
  return (
    <p className="flex flex-wrap items-center justify-center gap-2 text-[12px]">
      <span className="opacity-80">Payment hash</span>
      <span className="code-pill" title={value}>
        {short}
      </span>
      <button
        type="button"
        className="rounded-md border border-white/30 px-1.5 py-px font-mono text-[10.5px] uppercase tracking-[0.06em] text-white hover:bg-white/10"
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          });
        }}
        aria-label="Copy payment hash"
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </p>
  );
}

function browserStore(): KeyValueStore {
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
  } catch {
    // Storage blocked (Safari private mode with strict settings); fall back to memory.
  }
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
}

// ---------- camera ----------

function Camera({ onDecoded, paused, sending }: { onDecoded: (raw: string) => void; paused: boolean; sending: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<CameraState>("starting");
  const [attempt, setAttempt] = useState(0);
  const decodedRef = useRef(onDecoded);
  useEffect(() => {
    decodedRef.current = onDecoded;
  });

  useEffect(() => {
    let stream: MediaStream | null = null;
    const videoEl = videoRef.current;
    let raf = 0;
    let stopped = false;
    let lastFrame = 0;

    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      // Camera APIs exist only on secure origins (https or localhost).
      queueMicrotask(() => !stopped && setState("unavailable"));
      return () => {
        stopped = true;
      };
    }

    const loop = (t: number) => {
      if (stopped) return;
      raf = requestAnimationFrame(loop);
      if (t - lastFrame < FRAME_INTERVAL_MS) return;
      lastFrame = t;
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (!video || !canvas || video.readyState < 2) return;
      const { width, height } = decodeSize(video.videoWidth, video.videoHeight);
      if (!width) return;
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      const g = canvas.getContext("2d", { willReadFrequently: true });
      if (!g) return;
      g.drawImage(video, 0, 0, width, height);
      const raw = decodeQr(g.getImageData(0, 0, width, height).data, width, height);
      if (raw) decodedRef.current(raw);
    };

    navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }).then(
      (s) => {
        if (stopped) {
          // Unmounted (or re-run in development) before the camera opened: release it at once.
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        if (videoEl) {
          videoEl.srcObject = s;
          void videoEl.play().catch(() => undefined);
        }
        setState("scanning");
        raf = requestAnimationFrame(loop);
      },
      (err: unknown) => {
        if (stopped) return;
        const name = err instanceof DOMException ? err.name : "";
        if (name === "NotAllowedError" || name === "SecurityError") setState("denied");
        else if (name === "NotFoundError" || name === "OverconstrainedError") setState("no_camera");
        else setState("error");
      },
    );

    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
      if (videoEl) videoEl.srcObject = null;
    };
  }, [attempt]);

  const problem = state !== "scanning" && state !== "starting";
  const retry = () => {
    setState("starting");
    setAttempt((a) => a + 1);
  };

  return (
    <section aria-label="Camera" className="card p-2.5 sm:p-3">
      {/* The 4:3 frame is only for a live or starting camera; a problem is a card as tall as its text.
          The video stays mounted (hidden) so Try again can reattach the stream. */}
      <div className={cx("relative w-full overflow-hidden", problem ? "p-1.5" : "aspect-[3/2] rounded-[10px] bg-[#0b0c0e] sm:aspect-[4/3]")}>
        <video ref={videoRef} playsInline muted autoPlay aria-label="Camera preview" className={cx("h-full w-full object-cover", problem ? "hidden" : state !== "scanning" && "invisible")} />
        <canvas ref={canvasRef} className="hidden" aria-hidden="true" />
        {state === "scanning" && (
          <>
            <div aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-center pb-6">
              <div className={cx("aspect-square h-[62%] rounded-2xl border-[3px] transition-colors", paused ? "border-white/30" : "border-white/85")} />
            </div>
            <p className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-2 bg-gradient-to-t from-black/80 via-black/55 to-transparent px-2 pb-2 pt-7 text-center text-[13px] font-[540] text-white" aria-live="polite">
              {sending ? (
                <>
                  <Icon name="spinner" /> Checking ticket...
                </>
              ) : paused ? (
                "Showing the result..."
              ) : (
                "Point the camera at the guest's ticket QR code."
              )}
            </p>
          </>
        )}
        {state === "starting" && (
          <div className="absolute inset-0 flex items-center justify-center gap-2 text-[15px] text-white/85">
            <Icon name="spinner" /> Starting the camera...
          </div>
        )}
        {problem && <CameraProblem state={state} onRetry={retry} />}
      </div>
    </section>
  );
}

function CameraProblem({ state, onRetry }: { state: CameraState; onRetry: () => void }) {
  if (state === "denied") {
    return (
      <div className="grid gap-2 text-[14px] text-[var(--ink-2)]">
        <p className="flex items-center gap-2 text-[16px] font-[600] text-[var(--ink)]">
          <Icon name="alert" className="text-[var(--warn)]" />
          Camera access is blocked
        </p>
        <p>Allow the camera for this site, then try again. You can also check guests in by name below.</p>
        <ul className="grid list-disc gap-1 pl-5">
          <li>
            <span className="font-medium text-[var(--ink)]">iPhone (Safari):</span> tap <span className="font-medium">aA</span> in the address bar, then Website Settings, Camera, Allow.
          </li>
          <li>
            <span className="font-medium text-[var(--ink)]">Android (Chrome):</span> tap the icon left of the address, then Permissions, Camera, Allow.
          </li>
        </ul>
        <button type="button" className="btn btn-primary btn-sm mt-1 min-h-11 justify-self-start" onClick={onRetry}>
          <Icon name="refresh" /> Try again
        </button>
      </div>
    );
  }
  const text: Record<string, { title: string; body: string }> = {
    unavailable: { title: "Camera not available here", body: "This browser only offers the camera on a secure (https) page. Open the door link as sent, or check guests in by name below." },
    no_camera: { title: "No camera found", body: "This device has no usable camera. Check guests in by name below." },
    error: { title: "The camera did not start", body: "Another app may be using it. Close other camera apps and try again, or check guests in by name below." },
    stopped: { title: "Camera stopped", body: "Tap Try again to restart it." },
  };
  const t = text[state] ?? text.error!;
  return (
    <div className="grid gap-2 text-[14px] text-[var(--ink-2)]">
      <p className="flex items-center gap-2 text-[16px] font-[600] text-[var(--ink)]">
        <Icon name="alert" className="text-[var(--warn)]" />
        {t.title}
      </p>
      <p>{t.body}</p>
      {state !== "unavailable" && state !== "no_camera" && (
        <button type="button" className="btn btn-primary btn-sm mt-1 min-h-11 justify-self-start" onClick={onRetry}>
          <Icon name="refresh" /> Try again
        </button>
      )}
    </div>
  );
}

// ---------- check in by name ----------

function NameSearch({ token, tz, onResult, onNetworkError }: { token: string; tz: string; onResult: (r: ScanResult) => void; onNetworkError: (message: string) => void }) {
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const search = useResource<DoorGuestDto[]>(debounced.length >= 2 ? `door-search:${debounced}` : null, (signal) => doorApi.search(token, debounced, signal));

  const checkIn = (g: DoorGuestDto) => {
    setBusyId(g.rsvpId);
    doorApi.checkinByName(token, g.rsvpId).then(
      (r) => {
        setBusyId(null);
        onResult(r);
        search.refresh();
      },
      (err: unknown) => {
        setBusyId(null);
        onNetworkError(err instanceof Error ? err.message : "Please try again.");
      },
    );
  };

  return (
    <section aria-labelledby="by-name" className="ov-panel">
      <div className="panel-head grid gap-1">
        <h2 id="by-name" className="text-[16px]">
          Check in by name
        </h2>
        <p className="panel-sub">For guests without their ticket. No guest signature is recorded; the log notes this door.</p>
      </div>
      <div className="panel-body px-[18px] py-3.5">
        <div className="field">
          <label htmlFor="door-search" className="sr-only">
            Guest name or ticket
          </label>
          <input
            id="door-search"
            type="search"
            inputMode="search"
            autoComplete="off"
            placeholder="Type at least 2 letters"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="min-h-12 text-[16px]"
          />
        </div>
        <div className="mt-1" aria-live="polite">
          {debounced.length >= 2 && search.status === "loading" && !search.data && (
            <p className="loading py-3 text-[14px]">
              <Icon name="spinner" /> Searching...
            </p>
          )}
          {search.status === "error" && <p className="py-2 text-[14px] text-[var(--bad)]">{search.error.message}</p>}
          {debounced.length >= 2 && search.data && search.data.length === 0 && search.status === "ok" && <p className="small muted py-3">No guest matches &quot;{debounced}&quot;.</p>}
          {debounced.length >= 2 && search.data && search.data.length > 0 && (
            <ul className="grid">
              {search.data.map((g) => {
                const s = ticketStatusLabel(g.status);
                const done = g.checkedInAt !== null || g.status === "checked_in" || g.status === "admitted_late";
                return (
                  <li key={g.rsvpId} className="flex items-center justify-between gap-3 border-t border-[var(--line-2)] py-3 first:border-t-0">
                    <div className="grid min-w-0 gap-1">
                      <p className="truncate text-[15px] font-[560]">{g.name}</p>
                      <p className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--muted)]">
                        <span className="mono">{g.ticketId}</span>
                        <Chip tone={s.tone}>{s.label}</Chip>
                        {g.checkedInAt !== null && <span>at {formatClock(g.checkedInAt, tz)}</span>}
                      </p>
                    </div>
                    <button type="button" className={cx("btn min-h-11 shrink-0", done ? "btn-secondary" : "btn-primary")} disabled={done || busyId !== null} onClick={() => checkIn(g)}>
                      {busyId === g.rsvpId && <Icon name="spinner" />}
                      {done ? (g.status === "admitted_late" ? "Admitted" : "Checked in") : "Check in"}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
