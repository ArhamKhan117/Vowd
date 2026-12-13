"use client";
// Code check-in: the host's rotating 6-digit online code (and the "still here" code later), or a
// demo event's fixed venue code. The guest's tab signs ticket id, code and a server nonce with the
// ticket key, which proves this browser's ticket entered it.
import { useState, type FormEvent } from "react";
import { Button, Notice } from "@/components/ui";
import { ApiClientError, api } from "@/lib/client/api";
import { signWithTicketKey } from "@/lib/client/ticket-store";
import { codeCheckinMessage } from "@/lib/shared/signing";

type Purpose = "online_code" | "stayed" | "self_code";

export function CodeCheckin({
  rsvpId,
  ticketId,
  secret,
  ticketKey,
  purpose,
  onDone,
}: {
  rsvpId: string;
  ticketId: string;
  secret: string;
  ticketKey: CryptoKeyPair | null;
  purpose: Purpose;
  onDone: () => void;
}) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const valid = /^\d{6}$/.test(code);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid || !ticketKey) return;
    setBusy(true);
    setError(null);
    try {
      const { nonce } = await api.codeNonce(rsvpId, { purpose }, secret);
      const signature = await signWithTicketKey(ticketKey, codeCheckinMessage({ ticketId, code, nonce, purpose }));
      await api.submitCode(rsvpId, { code, nonce, signature, purpose }, secret);
      setOk(true);
      setCode("");
      onDone();
    } catch (err) {
      if (err instanceof ApiClientError && err.code === "wrong_code") {
        setError(
          purpose === "self_code"
            ? "That code did not match. Check the code on the self check-in page and try again."
            : "That code did not match. Codes change every minute; enter the one on screen now.",
        );
      } else {
        setError(err instanceof Error ? err.message : "Could not check in. Try again.");
      }
    } finally {
      setBusy(false);
    }
  };

  if (!ticketKey) {
    return <Notice tone="info">Enter the host&apos;s code from the browser you reserved with: only that browser holds your ticket key.</Notice>;
  }
  if (ok && purpose === "stayed") return <Notice tone="success">Thanks, you are marked as still here.</Notice>;

  return (
    <form onSubmit={submit} className="flex flex-col gap-2">
      <label htmlFor={`code-${purpose}`} className="text-[14px] font-medium text-ink">
        {purpose === "stayed"
          ? "Still here? Enter the second code"
          : purpose === "self_code"
            ? "Check yourself in with the venue code"
            : "Check in with the code on the host's screen"}
      </label>
      <div className="flex gap-2">
        <input
          id={`code-${purpose}`}
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="\d{6}"
          maxLength={6}
          placeholder="000000"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
          className="tabular h-12 w-40 min-w-0 rounded-lg border border-line-strong bg-surface px-3 text-center font-mono text-[20px] tracking-[0.3em] text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
          aria-describedby={`code-${purpose}-hint`}
        />
        <Button type="submit" size="lg" loading={busy} disabled={!valid}>
          {purpose === "stayed" ? "Send" : "Check in"}
        </Button>
      </div>
      <p id={`code-${purpose}-hint`} className="text-[12px] text-ink-3">
        {purpose === "self_code"
          ? "The code is shown on the event's self check-in page. Signed with this browser's ticket key."
          : "Signed with this browser's ticket key. The code changes every minute."}
      </p>
      {error && <Notice tone="error">{error}</Notice>}
    </form>
  );
}
