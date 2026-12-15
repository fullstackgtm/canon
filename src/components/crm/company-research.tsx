"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useDeadlinePassed } from "@/lib/use-deadline";

type Evidence = { domain: string; canResearch: boolean; reading?: boolean; retryAt?: number; limitReached?: boolean };
type Result<T> =
  | { status: "loading" | "loadFailed" | "requestFailed"; data?: undefined }
  | { status: "ready" | "requesting"; data: T | null };

export function useCompanyResearch<T extends Evidence>(
  accountId: string,
  cached: (args: { accountId: string }) => Promise<T | null>,
  research: (args: { accountId: string; expectedDomain: string }) => Promise<T | null>,
) {
  const [result, setResult] = useState<Result<T>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const requesting = useRef(false);
  const retryDue = useDeadlinePassed(result.data?.retryAt ?? null);

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const data = await cached({ accountId });
        if (!current) return;
        setResult({ status: "ready", data });
        if (data?.reading) timer = setTimeout(() => void load(), 2_000);
      } catch {
        if (current) setResult({ status: "loadFailed" });
      }
    }
    void load();
    return () => { current = false; clearTimeout(timer); };
  }, [cached, accountId, attempt]);

  function reload() {
    setResult({ status: "loading" });
    setAttempt((n) => n + 1);
  }

  const { status, data } = result;
  const busy = status === "requesting" || Boolean(data?.reading);
  const allowed = data?.canResearch || retryDue;
  async function start() {
    if (!data || !allowed || busy || requesting.current) return;
    requesting.current = true;
    setResult({ status: "requesting", data });
    try {
      const next = await research({ accountId, expectedDomain: data.domain });
      setResult({ status: "ready", data: next });
      if (next?.reading) setAttempt((n) => n + 1);
    } catch {
      setResult({ status: "requestFailed" });
    } finally {
      requesting.current = false;
    }
  }
  return { status, data, busy, allowed, start, reload };
}

export function ResearchControls({ lookup, checkedAt, label, pending, children }: {
  lookup: ReturnType<typeof useCompanyResearch>;
  checkedAt?: number;
  label: string;
  pending: string;
  children: ReactNode;
}) {
  const { status, data, busy, allowed, start, reload } = lookup;
  const id = useId();
  if (status === "loading") return <p role="status" className="text-sm text-muted-foreground">Loading saved results…</p>;
  if (status === "loadFailed" || status === "requestFailed") {
    return <div role="alert" className="text-sm">
      <p>{status === "loadFailed" ? "Saved results are unavailable." : "We couldn’t confirm the request. Check the saved results before trying again."}</p>
      <button type="button" className="view-action mt-2" onClick={reload}>Reload saved results</button>
    </div>;
  }
  if (!data) return <p className="text-sm text-muted-foreground">No public domain is available for this company.</p>;
  return <div className="mb-3 space-y-2 text-sm">
    <p id={id} className="break-words font-medium">{data.domain} <span className="font-normal text-muted-foreground">· {checkedAt === undefined ? "No saved results" : `Last checked ${new Date(checkedAt).toLocaleDateString()}`}</span></p>
    {busy ? <p role="status">{pending}</p>
      : data.limitReached ? <p role="status">Daily limit reached. Try again tomorrow.</p>
      : allowed ? <>
        <p id={`${id}-details`} className="text-muted-foreground">{children} Public results are shared across workspaces on this installation.</p>
        <button type="button" aria-describedby={`${id} ${id}-details`} className="view-action" onClick={() => void start()}>{label}</button>
      </> : data.retryAt !== undefined ? <p role="status">Try again after {new Date(data.retryAt).toLocaleString()}.</p> : null}
  </div>;
}
