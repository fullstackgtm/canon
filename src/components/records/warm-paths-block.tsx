"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useEffect, useState } from "react";
import { api } from "../../../convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import type { Hop } from "../../../convex/lib/linkedin/warmPaths";
import { getErrorMessage } from "@/lib/utils";
import { btn } from "./record-parts";

function HopEvidence({ hop }: { hop: Hop }) {
  return <p className="record-meta text-muted-foreground">{hop.company} · {hop.months} months · {Math.floor(hop.start / 12)}–{Math.floor(hop.end / 12)}<br />{hop.titles.filter(Boolean).join(" / ")}</p>;
}
type WarmPathsProps = { contactId: string; title: string };

export function WarmPathsBlock(props: WarmPathsProps) {
  return <ContactPaths key={props.contactId} {...props} />;
}
function ContactPaths({ contactId, title }: WarmPathsProps) {
  const session = useViewerSession();
  const [result, setResult] = useState<FunctionReturnType<typeof api.linkedinWarmPaths.forContact>>();
  const [error, setError] = useState<string>(), [message, setMessage] = useState<string>(), [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void session.run((client) => client.action(api.linkedinWarmPaths.forContact, { contactId }),
      (r) => { if (live) setResult(r); }, (e) => { if (live) setError(getErrorMessage(e)); });
    return () => { live = false; };
  }, [contactId, session]);
  function fail(cause: unknown): undefined {
    setBusy(false);
    setError(getErrorMessage(cause));
  }
  function fetchHistory() {
    if (!session.isActive()) return;
    setBusy(true);
    setError(undefined);
    void session.run((client) => client.action(api.linkedinWarmPaths.fetchHistory, { contactId }), (r) => {
      setMessage(r.message);
      void session.run((client) => client.action(api.linkedinWarmPaths.forContact, { contactId }), (paths) => {
        setBusy(false);
        setResult(paths);
      }, fail);
    }, fail);
  }
  return <section aria-label={title} className="record-panel record-panel-pad space-y-3">
    <h2 className="record-block-heading record-section-title">{title}</h2>
    {error ? <p role="alert">{error}</p> : !result ? <p role="status">Finding shared jobs…</p> : !result.identifier ? <p className="record-value text-muted-foreground">Add a LinkedIn profile URL to find introductions through your team.</p> : <>
      {!result.stored ? <><p className="record-value text-muted-foreground">Fetch this person’s job history to find shared employment. Uses paid data providers.</p>
        <button type="button" className={btn} disabled={busy} onClick={fetchHistory}>{busy ? "Fetching…" : "Fetch job history"}</button></> : result.paths.length ? <ol className="space-y-4">{result.paths.map(p => <li key={p.via} className="space-y-1">
          <p className="record-value font-medium">{p.member} → {p.name} → this person</p>
          <HopEvidence hop={p.first} /><HopEvidence hop={p.second} />
        </li>)}</ol> : <p className="record-value text-muted-foreground">No shared employment paths found in your team’s stored network.</p>}
    </>}
    {message && <p role="status" className="record-value text-muted-foreground">{message}</p>}
  </section>;
}
