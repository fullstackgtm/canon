"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { ViewerClient } from "@/lib/viewer-session";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useDeadlinePassed } from "@/lib/use-deadline";

type Evidence = { domain: string; canResearch: boolean; reading?: boolean; retryAt?: number; limitReached?: boolean };
type Result<T> =
  | { status: "loading" | "loadFailed" | "requestFailed"; data?: undefined }
  | { status: "ready" | "requesting"; data: T | null };

export function useCompanyResearch<T extends Evidence>(
  accountId: string,
  cached: (client: ViewerClient, args: { accountId: string }) => Promise<T | null>,
  research: (client: ViewerClient, args: { accountId: string; expectedDomain: string }) => Promise<T | null>,
) {
  const session = useViewerSession();
  const [result, setResult] = useState<Result<T>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const requesting = useRef(false);
  const retryDue = useDeadlinePassed(result.data?.retryAt ?? null);

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function load() {
      void session.run((client) => cached(client, { accountId }), (data) => {
        if (!current) return;
        setResult({ status: "ready", data });
        if (data?.reading) timer = setTimeout(() => void load(), 2_000);
      }, () => { if (current) setResult({ status: "loadFailed" }); });
    }
    void load();
    return () => { current = false; clearTimeout(timer); };
  }, [session, cached, accountId, attempt]);

  function reload() {
    setResult({ status: "loading" });
    setAttempt((n) => n + 1);
  }

  const { status, data } = result;
  const busy = status === "requesting" || Boolean(data?.reading);
  const allowed = data?.canResearch || retryDue;
  function start() {
    if (!session.isActive() || !data || !allowed || busy || requesting.current) return;
    requesting.current = true;
    setResult({ status: "requesting", data });
    void session.run((client) => research(client, { accountId, expectedDomain: data.domain }), (next) => {
      requesting.current = false;
      setResult({ status: "ready", data: next });
      if (next?.reading) setAttempt((n) => n + 1);
    }, () => {
      requesting.current = false;
      setResult({ status: "requestFailed" });
    });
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
