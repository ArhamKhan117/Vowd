"use client";
// Loads one resource with loading, error and refresh states. Loading is derived from a request
// key rather than set inside the effect, so a refetch never flashes stale "loading" state and
// the effect only sets state from async callbacks.
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiClientError } from "./api";

export type ResourceState<T> = { status: "loading"; data: T | undefined; error: null } | { status: "ok"; data: T; error: null } | { status: "error"; data: T | undefined; error: ApiClientError };

interface Settled<T> {
  key: string;
  data: T | undefined;
  error: ApiClientError | null;
}

function toClientError(err: unknown): ApiClientError {
  if (err instanceof ApiClientError) return err;
  return new ApiClientError(0, "unknown", err instanceof Error ? err.message : "Something went wrong.");
}

/**
 * `key` identifies the request (pass null to skip). `load` is read through a ref, so callers can
 * pass an inline arrow function without re-running the effect on every render.
 */
export function useResource<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>) {
  const [settled, setSettled] = useState<Settled<T>>({ key: "", data: undefined, error: null });
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });

  const requestKey = key === null ? null : `${key}#${nonce}`;

  useEffect(() => {
    if (requestKey === null) return;
    const ctrl = new AbortController();
    loadRef.current(ctrl.signal).then(
      (data) => {
        if (!ctrl.signal.aborted) setSettled({ key: requestKey, data, error: null });
      },
      (err: unknown) => {
        if (ctrl.signal.aborted) return;
        setSettled((prev) => ({ key: requestKey, data: prev.data, error: toClientError(err) }));
      },
    );
    return () => ctrl.abort();
  }, [requestKey]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  /** Replace the data in place (for example from a live stream) without refetching. */
  const mutate = useCallback((data: T) => setSettled((prev) => ({ key: prev.key, data, error: null })), []);

  let state: ResourceState<T>;
  if (requestKey === null || settled.key !== requestKey) {
    state = { status: "loading", data: settled.data, error: null };
  } else if (settled.error) {
    state = { status: "error", data: settled.data, error: settled.error };
  } else {
    state = { status: "ok", data: settled.data as T, error: null };
  }
  return { ...state, refresh, mutate };
}
