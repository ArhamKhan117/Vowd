"use client";
// "Try as a demo host": opens a fresh, labelled demo host account without email, for judges.
// Renders nothing unless the server has demo accounts turned on.
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, MockLabel, cx } from "@/components/ui";
import { ApiClientError, hostApi } from "./api";
import { useResource } from "./use-resource";

/** Demo accounts get emails like demo-abc@demo.vowd. */
export function isDemoHostEmail(email: string): boolean {
  return email.endsWith("@demo.vowd");
}

export function DemoHostButton({ variant = "secondary", size = "lg", className, divider = false }: { variant?: "primary" | "secondary"; size?: "md" | "lg"; className?: string; divider?: boolean }) {
  const router = useRouter();
  const status = useResource("demo-login-status", (signal) => hostApi.demoLoginStatus(signal));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (status.status !== "ok" || !status.data.enabled) return null;

  const start = () => {
    setBusy(true);
    setError(null);
    hostApi.demoLogin().then(
      () => router.push("/host"),
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof ApiClientError ? err.message : "Could not start a demo account. Please try again.");
      },
    );
  };

  return (
    <div className={cx("flex flex-col gap-2", className)}>
      {divider && (
        <div className="flex items-center gap-3 text-[13px] text-ink-3" aria-hidden="true">
          <span className="h-px flex-1 bg-line" />
          or
          <span className="h-px flex-1 bg-line" />
        </div>
      )}
      <Button variant={variant} size={size} loading={busy} onClick={start}>
        Try as a demo host (no email)
      </Button>
      <span>
        <MockLabel>demo account; hosts sign in with an email link</MockLabel>
      </span>
      {error && (
        <p role="alert" className="text-[13px] text-kept">
          {error}
        </p>
      )}
    </div>
  );
}
