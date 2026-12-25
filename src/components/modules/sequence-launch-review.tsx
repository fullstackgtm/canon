"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useEffect, useRef, useState } from "react";
import type { SequencePreflight } from "../../../convex/lib/sequences/preflight";
import { CREDIT_RATES } from "../../../convex/lib/creditPacks";
import { api } from "../../../convex/_generated/api";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { getErrorMessage } from "@/lib/utils";
import { credits, plural } from "@/components/crm/add-records/phrases";

const button = "border border-border px-3 py-1.5 text-sm disabled:opacity-50";
export function SequenceLaunchReview({ module, docKey: sequenceKey, onClose, onApprove }: { module: string; docKey: string; onClose: () => void; onApprove: (token: string) => Promise<void> }) {
  const session = useViewerSession();
  const [review, setReview] = useState<SequencePreflight | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const stop = useRef(false);
  const [progress, setProgress] = useState("");
  const [summary, setSummary] = useState("");
  useEffect(() => {
    let live = true;
    void session.run(
      (client) => client.action(api.sequenceVariables.review, { module, key: sequenceKey }),
      (result) => { if (live) setReview(result); },
      (cause) => { if (live) setError(getErrorMessage(cause)); },
    );
    return () => { stop.current = true; live = false; };
  }, [session, module, sequenceKey]);
  async function verify() {
    if (!review || busy || !session.isActive()) return;
    const targets = review.unchecked;
    stop.current = false;
    setBusy(true); setError(null); setSummary("");
    let completed = 0, skipped = 0, pending = 0;
    try {
      await session.run(async client => {
        for (const [index, target] of targets.entries()) {
          if (stop.current || !session.isActive()) break;
          setProgress(`Checking ${index + 1} of ${targets.length}`);
          const result = await client.action(api.sequenceVariables.verifyEmail, { module, key: sequenceKey, ...target });
          if (result === "pending") pending++;
          else if (result === "changed" || result === "busy") skipped++;
          else completed++;
        }
      }, () => {}, cause => { setError(getErrorMessage(cause)); });
      await session.run(client => client.action(api.sequenceVariables.review, { module, key: sequenceKey }), result => {
        setReview(result);
        setSummary([
          `${completed} of ${targets.length} checks completed.`,
          ...(pending ? [`${pending} had no answer yet, at no charge.`] : []),
          ...(skipped ? [`${skipped} skipped at no charge, because the contact changed, you can't edit it or someone else is checking it.`] : []),
        ].join(" "));
      }, cause => { setError(getErrorMessage(cause)); });
    } finally { setProgress(""); setBusy(false); }
  }
  async function run(exclude?: SequencePreflight["failures"][number]) {
    if (busy || !session.isActive()) return;
    setBusy(true); setError(null);
    let approval: string | null = null;
    try {
      const current = await session.run(async (client) => {
        if (exclude) await client.mutation(api.modules.transition, {
          module, machine: "enrollment", name: "finish", key: exclude.key, expect: exclude.version,
        });
        return client.action(api.sequenceVariables.review, { module, key: sequenceKey });
      }, (result) => {
        setReview(result);
        if (!exclude && result.ready && result.token) approval = result.token;
      }, (cause) => { setError(getErrorMessage(cause)); });
      if (current !== "published" || !approval) return;
      const token = approval;
      await session.run((client) => client.step(() => onApprove(token)), () => {}, (e) => { setError(getErrorMessage(e)); });
    } finally { setBusy(false); }
  }
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}><DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
    <DialogTitle>Read it as they will</DialogTitle>
    <p className="text-sm text-muted-foreground">Nothing is sent when you launch: each email waits for you in Tasks. Someone whose address is known not to work can&apos;t be launched.</p>
    {!review ? <p>Checking recipients...</p> : <>
      <p className="text-sm">{plural(review.recipients, "person", "people")}. Below is every email as {review.samples.length < review.recipients ? <>the first {review.samples.length} will see it</> : "they will see it"}.</p>
      {summary && <p role="status" className="text-sm">{summary}</p>}
      {!!review.unchecked?.length && <section className="space-y-2 border border-border p-3 text-sm">
        <p>Check {review.unchecked.length} unchecked {review.unchecked.length === 1 ? "address" : "addresses"} at {credits(CREDIT_RATES.emailVerification)} per completed check, including invalid and catch-all results. Pending or failed checks are free. This is optional: you send each email yourself.</p>
        {progress ? <><p role="status">{progress}</p><button className={button} onClick={() => { stop.current = true; }}>Stop after this check</button></>
          : <button className={button} disabled={busy} onClick={() => void verify()}>Verify emails · up to {credits(review.unchecked.length * CREDIT_RATES.emailVerification)}</button>}
      </section>}
      {review.waiting && <p className="text-sm">{plural(review.waiting.recipients, "address is", "addresses are")} still with the email checker. Reopen this review after {new Date(Math.ceil(review.waiting.retryAt / 60_000) * 60_000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} to check again.</p>}
      <div className="space-y-3" data-testid="sequence-variable-samples">{review.samples.map((sample) => <section key={sample.key} className="border border-border p-3">
        <h3 className="font-medium">{sample.name}</h3>
        {sample.messages.map((message, i) => <div key={i} className="mt-2 space-y-2 text-sm">
          <p className="text-xs text-muted-foreground">Step {message.step}, variant {message.variant}</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3">{Object.entries(message.values).map(([name, value]) => <div className="contents" key={name}><dt className="text-muted-foreground">{name}</dt><dd>{value || "Missing"}</dd></div>)}</dl>
          <p className="font-medium">{message.subject}</p><p className="whitespace-pre-wrap">{message.body}</p>
        </div>)}
      </section>)}</div>
      {review.failures.length > 0 && <section className="space-y-2 border border-destructive p-3" data-testid="sequence-variable-refusal">
        <h3 className="font-medium">Approval refused for {review.failures.length} {review.failures.length === 1 ? "recipient" : "recipients"}</h3>
        <p className="text-sm">Fix these recipients or exclude them from this sequence to approve.</p>
        {review.failures.map((failure) => <div key={failure.key} className="flex items-start justify-between gap-3 text-sm"><div><p className="font-medium">{failure.name}</p><ul>{failure.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul></div>
          <button type="button" className={button} disabled={busy} onClick={() => void run(failure)}>Exclude {failure.name}</button>
        </div>)}
      </section>}
      {review.ready && <p className="text-sm" data-testid="sequence-variable-ready">Every email is complete. Ready to launch.</p>}
    </>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <div className="flex justify-end gap-2"><button className={button} disabled={busy} onClick={onClose}>Cancel</button><button className={button} disabled={busy || !review?.ready} onClick={() => void run()}>Approve launch</button></div>
  </DialogContent></Dialog>;
}
