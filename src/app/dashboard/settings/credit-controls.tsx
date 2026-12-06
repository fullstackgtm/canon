"use client";

import type { FunctionReturnType } from "convex/server";
import { useState } from "react";
import { useConvex, useMutation, useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import { ledgerCsvCell } from "../../../../convex/lib/creditUsage";

const input = "border border-border bg-background px-2 py-1 text-sm w-full";
const button = "border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";

export function CreditControls() {
  const limits = useQuery(api.credits.limits, {});
  const actions = useQuery(api.credits.actions, {});
  const save = useMutation(api.credits.setLimits);
  const convex = useConvex();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function download() {
    setBusy(true); setMessage("");
    try {
      const until = Date.now();
      const since = until - 30 * 86400000;
      let cursor: string | null = null;
      const lines = ["Time (UTC),Reference,Kind,Credits,Pending,Action,Note"];
      for (;;) {
        const result: FunctionReturnType<typeof api.credits.ledger> = await convex.query(api.credits.ledger, { since, until, paginationOpts: { numItems: 200, cursor } });
        for (const r of result.page) lines.push([new Date(r.at).toISOString(), r.ref, r.kind, r.credits, String(r.pending), r.action, r.note].map(ledgerCsvCell).join(","));
        if (result.isDone) break;
        cursor = result.continueCursor;
      }
      const url = URL.createObjectURL(new Blob([lines.join("\r\n")], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a"); link.href = url; link.download = "credit-ledger-30-days.csv"; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { setMessage(error instanceof Error ? error.message : "Export failed."); }
    finally { setBusy(false); }
  }
  if (!limits) return null;
  return <section className="border border-border bg-card p-6 space-y-4">
    <h2 className="text-lg font-semibold">Credit limits and alerts</h2>
    <p className="text-sm">{limits.used === null ? "Usage total unavailable; export the ledger." : `${limits.used.toLocaleString()} credits`} used or reserved this UTC month{limits.monthlyCap === null ? ". No monthly cap." : ` of ${limits.monthlyCap.toLocaleString()}.`}</p>
    {limits.blocked && <p role="status" className="text-sm text-warning">Monthly credit cap reached. Credit spending is blocked until next month or an admin raises the cap.</p>}
    <p className="text-xs text-muted-foreground">Caps include free credits and reservations. The free market fill uses no credits. Alerts go to admins in the notification bell, once per UTC month.</p>
    {limits.canManage && <form key={`${limits.monthlyCap}/${limits.lowBalance}/${limits.capPercent}`} className="space-y-3" onSubmit={async e => {
      e.preventDefault(); const data = new FormData(e.currentTarget);
      const value = (name: string) => String(data.get(name) ?? "").trim() === "" ? null : Number(data.get(name));
      setBusy(true); setMessage("");
      try { await save({ monthlyCap: value("cap"), lowBalance: value("low"), capPercent: value("percent") }); setMessage("Saved."); }
      catch (error) { setMessage(error instanceof Error ? error.message : "Could not save."); }
      finally { setBusy(false); }
    }}>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-xs">Monthly cap (credits)<input name="cap" type="number" min="0" step="any" placeholder="Off" defaultValue={limits.monthlyCap ?? ""} className={input} /></label>
        <label className="text-xs">Low balance alert (credits)<input name="low" type="number" min="0" step="any" placeholder="Off" defaultValue={limits.lowBalance ?? ""} className={input} /></label>
        <label className="text-xs">Cap alert (%)<input name="percent" type="number" min="0.01" max="100" step="any" placeholder="Off" defaultValue={limits.capPercent ?? ""} className={input} /></label>
      </div>
      <p className="text-xs text-muted-foreground">Leave a field blank to turn it off.</p>
      <button disabled={busy} className={button}>Save limits and alerts</button>
    </form>}
    <div className="flex justify-between gap-3"><h3 className="font-semibold">Credits by action · last 30 days</h3><button disabled={busy} onClick={() => void download()} className={button}>Download ledger CSV</button></div>
    {actions?.complete === false ? <p className="text-sm">Too many entries for this summary. Download the full ledger.</p> : <table className="w-full text-sm"><thead><tr className="text-left"><th>Action</th><th className="text-right">Credits used or held</th></tr></thead><tbody>{actions?.actions.map(a => <tr key={a.action} className="border-t border-border"><td className="py-2">{a.action}</td><td className="text-right tabular-nums">{a.credits.toLocaleString()}</td></tr>)}</tbody></table>}
    <p role="status" className="text-sm">{message}</p>
  </section>;
}
