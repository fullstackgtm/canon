"use client";

import { useViewerSession } from "@/components/shell/viewer-session";

import { useState, type ReactNode } from "react";
import { Clock3, Zap } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { methodNeedsConfirmation, methodResultMessage, requiredMethodArgs, type ActionMethod, type MethodArgField } from "../../../recipes/methodActions";
import { viewerToast } from "@/lib/viewer-toast";
import { RecordActionControl } from "@/components/ui/record-action-control";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn, getErrorMessage } from "@/lib/utils";
import { announceRecordsSaved } from "./record-context";
import { btn } from "./record-parts";

/** The record a method runs on; `companyId` prefills an `accountId` argument. */
export type MethodRecord = { object: string; id: string; companyId?: string | null };

const initialArgs = (fields: MethodArgField[], record: MethodRecord): Record<string, string> =>
  Object.fromEntries(fields.map((f) => [f.name, f.name === "accountId" && record.companyId ? record.companyId : f.type === "boolean" ? "false" : ""]));

function argValues(fields: MethodArgField[], raw: Record<string, string>): Record<string, unknown> | string {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const value = (raw[f.name] ?? "").trim();
    if (f.type === "boolean") { out[f.name] = value === "true"; continue; }
    if (!value) return `${f.label} is required`;
    if (f.type === "number") {
      const n = Number(value);
      if (!Number.isFinite(n)) return `${f.label} must be a number`;
      out[f.name] = n;
    } else out[f.name] = value;
  }
  return out;
}

/**
 * One of the object's methods as a record action: it runs on click, or after a confirmation that asks for its arguments,
 * through objects.callScoped, which admits the call again. A pinned button shows the method's label; the Actions & rules
 * rail passes its own `trigger` (Run).
 */
export function MethodAction({ record, method, menu, refresh, trigger, className }: {
  record: MethodRecord; method: ActionMethod; menu?: boolean; refresh?: () => unknown; trigger?: ReactNode; className?: string;
}) {
  const session = useViewerSession();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const fields = requiredMethodArgs(method.args) ?? [];
  const [raw, setRaw] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState("");
  async function run(args?: Record<string, unknown>) {
    setBusy(true);
    const failed = (cause: unknown): undefined => {
      setBusy(false);
      void viewerToast(session).error(getErrorMessage(cause));
    };
    const finish = (): undefined => { setBusy(false); setOpen(false); };
    let pending: Promise<unknown> | undefined;
    await session.run((client) => client.action(api.objects.callScoped, {
      object: record.object, id: record.id, method: method.name, ...(args && Object.keys(args).length ? { args } : {}),
    }), (result) => {
      const { ok, message, saved } = methodResultMessage(method.label, result);
      if (!ok) { setBusy(false); void viewerToast(session).error(message); return; }
      void viewerToast(session).success(method.source === "rule" && result.status === "started" ? `${method.label} is running. Its run is on the Automations page.` : message);
      if (saved) announceRecordsSaved(session, [], [record.object]);
      if (!refresh) { finish(); return; }
      try {
        const read = Promise.resolve(refresh());
        pending = session.run((client) => client.step(() => read), finish, failed);
      } catch (cause) { failed(cause); }
    }, failed);
    await pending;
  }
  function start() {
    if (!methodNeedsConfirmation(method)) { void run(); return; }
    setRaw(initialArgs(fields, record));
    setProblem("");
    setOpen(true);
  }
  async function confirm(event: React.FormEvent) {
    event.preventDefault();
    const args = argValues(fields, raw);
    if (typeof args === "string") { setProblem(args); return; }
    await run(args);
  }
  const cue = method.source === "rule" ? "From an automation rule" : method.latency === "job" ? "Runs in the background" : undefined;
  const Cue = method.source === "rule" ? Zap : Clock3;
  return <>
    <RecordActionControl menu={menu} disabled={busy} onClick={start} className={className ?? btn} title={cue ?? method.description} data-method-action={method.name}>
      {trigger ?? <>{method.label}{cue && <Cue className="h-3 w-3 opacity-60" aria-label={cue} />}</>}
    </RecordActionControl>
    {open && <Dialog open onOpenChange={(next) => { if (!busy) setOpen(next); }}>
      <DialogContent>
        <DialogTitle>{method.label}</DialogTitle>
        <form className="space-y-3" onSubmit={(event) => void confirm(event)}>
          <p className="record-value text-muted-foreground">{method.description}</p>
          {method.cost && <p className="record-value"><strong>Cost: </strong>{method.cost}</p>}
          {method.risk === "dangerous" && <p className="record-value text-destructive">This change is hard to undo.</p>}
          {fields.map((f) => <label key={f.name} className="block record-label">{f.label}
            {f.type === "enum" || f.type === "boolean"
              ? <select className="mt-1 block w-full border border-border bg-background px-2 py-1 record-value" value={raw[f.name] ?? ""} onChange={(e) => setRaw((r) => ({ ...r, [f.name]: e.target.value }))}>
                {f.type === "boolean" ? <><option value="false">No</option><option value="true">Yes</option></> : <><option value="">Choose…</option>{f.options!.map((o) => <option key={o} value={o}>{o}</option>)}</>}
              </select>
              : <input className="mt-1 block w-full border border-border bg-background px-2 py-1 record-value" type={f.type === "number" ? "number" : "text"} required value={raw[f.name] ?? ""}
                onChange={(e) => setRaw((r) => ({ ...r, [f.name]: e.target.value }))} />}
            {f.description && <span className="block record-meta text-muted-foreground">{f.description}</span>}
          </label>)}
          {problem && <p role="alert" className="record-value text-destructive">{problem}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className={btn} disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
            <button type="submit" className={cn(btn, "bg-primary text-primary-foreground hover:bg-primary/85")} disabled={busy}>{busy ? "Running…" : method.label}</button>
          </div>
        </form>
      </DialogContent>
    </Dialog>}
  </>;
}
