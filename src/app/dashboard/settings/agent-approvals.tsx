"use client";

import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import type { ApprovalMode } from "../../../../convex/lib/mcpApproval";
import { actionLabel, ApprovalReview } from "@/components/approval-review";
import { SelectField } from "@/components/ui/select";
import { NoEmailYet, useNoticeEmail } from "@/components/shell/email-switch";
import { useOutboundAvailable } from "@/hooks/use-outbound-available";
import { runApproval, runText } from "@/lib/run-approval";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { toast } from "@/lib/toast";

const options = [
  { value: "browser", label: "Approve in Canon" },
  { value: "elicitation", label: "Confirm in the client" },
  { value: "agent", label: "Agent can confirm" },
  { value: "automatic", label: "Run immediately" },
];
const button = "border border-border px-3 py-1 text-sm hover:bg-muted disabled:opacity-50";
type Rules = Record<string, ApprovalMode>;

function PolicyEditor({ actions, policy, admin }: { actions: string[]; policy: { mode: ApprovalMode; overrides: Rules }; admin: boolean }) {
  const save = useMutation(api.mcpApprovals.savePolicy);
  const [mode, setMode] = useState<ApprovalMode | null>(null);
  const [edits, setEdits] = useState<Record<string, ApprovalMode | null>>({});
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const overrides = { ...policy.overrides };
  for (const [key, value] of Object.entries(edits)) {
    if (value) overrides[key] = value;
    else delete overrides[key];
  }
  const matches = [...new Set([...Object.keys(overrides), ...actions])].filter(key =>
    `${actionLabel(key)} ${key}`.toLowerCase().includes(search.trim().toLowerCase()));
  async function persist() {
    setBusy(true);
    try {
      await save({ mode: mode ?? policy.mode, overrides });
      setMode(null);
      setEdits({});
      toast.success("Approval policy saved");
    } catch (error) { toast.error(error instanceof Error ? error.message : "Could not save approval policy"); }
    finally { setBusy(false); }
  }
  return <section className="space-y-3 border border-border bg-card p-4 text-sm" aria-label="Approval policy">
    <h2 className="font-medium">Workspace approval rules</h2>
    <p>These rules apply to risky actions across all agents. Routine edits use your existing permissions. Connections can require stricter review.</p>
    <label className="block">Default for risky actions
      <SelectField disabled={!admin || busy} value={mode ?? policy.mode} onValueChange={v => setMode(v as ApprovalMode)} options={options} />
    </label>
    <p className="text-xs text-muted-foreground">Only approval in Canon requires a signed-in person. Client confirmation trusts the client and falls back to Canon without form support. Agent confirmation and immediate execution allow unattended changes.</p>
    <h3 className="font-medium">Action rules · {Object.keys(overrides).length} overrides</h3>
    <p className="text-xs text-muted-foreground">Action rules replace the tool default. Linked actions like account and contact merges share the stricter rule. Use immediate execution only for actions you trust across the workspace.</p>
    <input type="search" className="w-full border border-border bg-background p-2" aria-label="Search actions" placeholder="Search actions, e.g. archive or merge" value={search} onChange={e => setSearch(e.target.value)} />
    <div className="max-h-80 divide-y divide-border overflow-auto">
      {!matches.length && <p>No matching actions.</p>}
      {matches.map(key => <label key={key} className="flex flex-wrap items-center justify-between gap-2 py-2">
        <span>{actionLabel(key)}<span className="block text-xs text-muted-foreground">{key}</span></span>
        <SelectField disabled={!admin || busy} aria-label={actionLabel(key)} value={overrides[key] ?? ""}
          options={[{ value: "", label: "Inherit rule" }, ...options]}
          onValueChange={value => setEdits(prev => ({ ...prev, [key]: value ? value as ApprovalMode : null }))} />
      </label>)}
    </div>
    {admin && <button className={button} disabled={busy || (!mode && !Object.keys(edits).length)} onClick={persist}>Save approval rules</button>}
  </section>;
}

function ApprovalEmails() {
  const available = useOutboundAvailable();
  const choice = useOptionalQuery(api.outbound.approvalEmailChoice, available ? {} : "skip");
  const save = useMutation(api.outbound.setEmailChoice);
  const [busy, setBusy] = useState(false);
  const blocked = useNoticeEmail()?.through === null;
  if (!choice) return null;
  if (blocked) return <NoEmailYet about="about calls waiting for approval" />;
  return <section className="space-y-2 text-sm">
    <label className="flex flex-wrap items-center justify-between gap-2 font-medium">Email me about calls waiting for approval
      <SelectField disabled={busy} value={choice.mode} options={[
        { value: "instant", label: "At most every 30 minutes" },
        { value: "digest", label: "Once a day, after 08:00 UTC" },
        { value: "off", label: "Off" },
      ]} onValueChange={async mode => {
        if (mode !== "instant" && mode !== "digest" && mode !== "off") return;
        setBusy(true);
        try { await save({ moduleId: choice.moduleId, mode }); }
        catch { toast.error("Could not save your approval email setting"); }
        finally { setBusy(false); }
      }} />
    </label>
    <p className="text-xs text-muted-foreground">You’ll still see notices in Canon. Calls expire after 24 hours.</p>
  </section>;
}

export function AgentApprovals({ actions }: { actions: string[] }) {
  const policy = useQuery(api.mcpApprovals.policy);
  const pending = useQuery(api.mcpApprovals.list, { browserOnly: true });
  const me = useQuery(api.users.me);
  const decide = useMutation(api.mcpApprovals.decide);
  const [busy, setBusy] = useState("");
  const [result, setResult] = useState<string[]>([]);
  // The card that was pressed leaves the list, so the page moves to what came of it.
  const outcome = useRef<HTMLDivElement>(null);
  useEffect(() => { if (result.length) outcome.current?.scrollIntoView({ block: "center" }); }, [result]);
  const waiting = pending?.filter(row => row.status === "pending") ?? [];
  const approved = pending?.filter(row => row.status === "approved") ?? [];
  async function review(rows: typeof waiting, approve: boolean) {
    setResult([]);
    for (const [i, row] of rows.entries()) {
      const what = actionLabel(row.action ? `${row.tool}.${row.action}` : row.tool);
      setBusy(`${approve ? "Running" : "Saving"}${rows.length > 1 ? ` ${i + 1} of ${rows.length}` : ""}…`);
      let said: string;
      if (approve) said = runText(await runApproval(row._id), what, row.agentName ?? "your agent");
      else {
        try { await decide({ id: row._id, approve }); said = `${what}: ${row.status === "approved" ? "revoked" : "denied"}. It will not run.`; }
        catch (error) { said = `${what}: could not confirm. ${error instanceof Error ? error.message : "Check its status"}`; }
      }
      setResult((lines) => [...lines, said]);
    }
    setBusy("");
  }
  function card(row: typeof waiting[number]) {
    const needsDecision = row.status === "pending";
    return <article key={row._id} className="space-y-2 border border-border p-4">
      <ApprovalReview call={row} />
      <p className="break-all text-xs text-muted-foreground">Requested by <span title={row.clientId}>{row.agentName ?? "an agent"}</span> · Expires {new Date(row.expiresAt).toLocaleString()} · {row._id}</p>
      <div className="flex gap-3">
        <button disabled={!!busy} className={button} onClick={() => review([row], true)}>{needsDecision ? "Approve" : "Run now"}</button>
        <button disabled={!!busy} className={button} onClick={() => review([row], false)}>{needsDecision ? "Deny" : "Revoke approval"}</button>
      </div>
    </article>;
  }
  return <div id="agent-approvals" className="max-w-3xl space-y-6">
    <section className="space-y-3" aria-label="Waiting on you">
      <h2 className="font-medium">Waiting on you · {waiting.length}</h2>
      <div ref={outcome} role="status" className="space-y-1 break-words text-sm">
        {result.map((line, i) => <p key={i}>{line}</p>)}
        {busy && <p>{busy}</p>}
      </div>
      {pending === undefined ? <p>Loading approvals…</p> : !waiting.length && <p>No actions need your decision.</p>}
      {waiting.map(card)}
      {waiting.length > 1 && <>
        <p className="text-xs">Each approval runs one request, once. If one fails, the others still run.</p>
        <button disabled={!!busy} className={button} onClick={() => review(waiting, true)}>Approve all {waiting.length} shown</button>
      </>}
    </section>
    {approved.length > 0 && <section className="space-y-3" aria-label="Approved, not run yet">
      <h2 className="font-medium">Approved, not run yet · {approved.length}</h2>
      <p className="text-sm text-muted-foreground">Nothing has changed yet. Run these here, or ask your agent to. You can revoke an approval until it runs.</p>
      {approved.map(card)}
    </section>}
    <ApprovalEmails />
    {me && policy && <PolicyEditor key={me.orgId} actions={actions} policy={policy} admin={me.role === "admin"} />}
  </div>;
}
