"use client";

import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import { SelectField } from "@/components/ui/select";
import { toast } from "@/lib/toast";
import type { ApprovalMode } from "../../../../convex/lib/mcpApproval";

const options = ["automatic", "agent", "elicitation", "browser"].map(value => ({ value, label: value === "automatic" ? "Automatic — run immediately" : value === "agent" ? "Agent — confirm stored call" : value === "elicitation" ? "Elicitation — person confirms in client" : "Browser — person approves" }));
export function AgentApprovals() {
  const policy = useQuery(api.mcpApprovals.policy);
  const pending = useQuery(api.mcpApprovals.list, { browserOnly: true });
  const me = useQuery(api.users.me);
  const save = useMutation(api.mcpApprovals.savePolicy);
  const decide = useMutation(api.mcpApprovals.decide);
  const [mode, setMode] = useState<ApprovalMode | null>(null);
  const [overrides, setOverrides] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function persist() {
    if (!policy) return;
    setBusy(true);
    try {
      const parsed: Record<string, ApprovalMode> = {};
      for (const line of (overrides ?? Object.entries(policy.overrides).map(([key, value]) => `${key}=${value}`).join("\n")).split("\n").filter(l => l.trim())) {
        const [key, value, extra] = line.trim().split("=");
        if (extra || !["automatic", "agent", "elicitation", "browser"].includes(value)) throw new Error("Use tool=mode or tool.action=mode, one per line.");
        parsed[key.trim()] = value as ApprovalMode;
      }
      await save({ mode: mode ?? policy.mode, overrides: parsed });
      setMode(null); setOverrides(null); toast.success("Approval policy saved");
    } catch (error) { toast.error(error instanceof Error ? error.message : "Could not save approval policy"); }
    finally { setBusy(false); }
  }
  const waiting = pending?.filter(row => row.mode === "browser") ?? [];
  // Admins tune the policy; everyone decides browser approvals waiting on them. With neither, there is nothing to show.
  if (!(me?.role === "admin" && policy) && !waiting.length) return null;
  return <section id="agent-approvals" className="mt-6 space-y-4 border border-border bg-card p-6">
    <h2 className="text-lg font-semibold">Agent approvals</h2>
    {me?.role === "admin" && policy && <details className="space-y-3">
      <summary className="cursor-pointer text-sm text-muted-foreground">Risky agent calls run as <span className="font-medium text-foreground">{options.find(o => o.value === policy.mode)?.label ?? policy.mode}</span>{Object.keys(policy.overrides).length ? `, with ${Object.keys(policy.overrides).length} per-tool override${Object.keys(policy.overrides).length === 1 ? "" : "s"}` : ""}. Change</summary>
      <p className="text-sm text-muted-foreground">Dangerous MCP calls follow the workspace policy. A connection URL can require stricter approval. Automatic is the default.</p>
      <label className="block text-sm">Workspace approval mode<SelectField value={mode ?? policy.mode} onValueChange={v => setMode(v as ApprovalMode)} options={options} /></label>
      <label className="block text-sm">Per-tool overrides<textarea className="mt-1 block min-h-24 w-full border border-border bg-background p-2 font-mono text-sm" aria-label="Per-tool overrides" placeholder="canon_delete_record=browser" value={overrides ?? Object.entries(policy.overrides).map(([key, value]) => `${key}=${value}`).join("\n")} onChange={e => setOverrides(e.target.value)} /></label>
      <p className="text-xs text-muted-foreground">One tool=mode or tool.action=mode per line. Modes: automatic, agent, elicitation, browser. An override replaces the global default for that tool or action.</p>
      <button className="bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50" disabled={busy} onClick={persist}>Save approval policy</button>
    </details>}
    {waiting.map(row => <article key={row._id} className="space-y-2 border border-border p-4">
      <h3 className="font-medium">{row.tool}{row.action ? ` · ${row.action}` : ""}</h3>
      <p className="text-xs text-muted-foreground">Client: {row.clientId} · {new Date(row.createdAt).toLocaleString()} · {row.status}</p>
      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(row.args, null, 2)}</pre>
      {row.status === "pending" && <div className="flex gap-3">{[true, false].map(approve => <button key={String(approve)} disabled={busy} className="border border-border px-3 py-1 text-sm disabled:opacity-50" onClick={async () => {
        setBusy(true);
        try { await decide({ id: row._id, approve }); toast.success(approve ? "Approved. The agent can now confirm." : "Denied"); }
        catch (error) { toast.error(error instanceof Error ? error.message : "Decision failed"); }
        finally { setBusy(false); }
      }}>{approve ? "Approve" : "Deny"}</button>)}</div>}
    </article>)}
  </section>;
}
