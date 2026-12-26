"use client";

import Link from "next/link";
import { useQuery } from "convex/react";
import { actionLabel } from "@/components/approval-review";
import { SelectField } from "@/components/ui/select";
import { api } from "../../../../convex/_generated/api";

export type Choices = { access: "readOnly" | "readWrite"; approvals?: "ask" | "automatic"; renews: boolean };
export const defaults: Choices = { access: "readWrite", approvals: "ask", renews: false };
export const button = "rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";

/** What an agent may do, chosen by the member it acts as. The same for every way of connecting one. */
export function AccessChoices({ value, change, disabled }: { value: Choices; change: (next: Choices) => void; disabled?: boolean }) {
  const admin = useQuery(api.users.me)?.role === "admin";
  const policy = useQuery(api.mcpApprovals.policy);
  const readOnly = value.access === "readOnly";
  const modes = { automatic: "Run immediately", agent: "Agent confirms", elicitation: "Confirm in client", browser: "Approve in Canon" };
  const row = "flex flex-wrap items-center justify-between gap-1";
  return <fieldset disabled={disabled} className="space-y-2 text-sm">
    <label className={row}>Access
      <SelectField aria-label="Access" value={value.access} disabled={disabled}
        options={[{ value: "readWrite", label: "Read and write" }, { value: "readOnly", label: "Read only" }]}
        onValueChange={v => change(v === "readOnly" ? { ...value, access: "readOnly", approvals: "ask" } : { ...value, access: "readWrite" })} />
    </label>
    <label className={row}>Dangerous actions
      <SelectField aria-label="Dangerous actions" value={value.approvals ?? "workspace"} disabled={disabled || readOnly}
        options={[...(value.approvals ? [] : [{ value: "workspace", label: "Follows the workspace rule", disabled: true }]), { value: "ask", label: "Ask me" }, { value: "automatic", label: "Run without asking", disabled: !admin }]}
        onValueChange={v => change({ ...value, approvals: v === "automatic" ? "automatic" : "ask" })} />
    </label>
    <label className={row}>Token lifetime
      <SelectField aria-label="Token lifetime" value={value.renews ? "renew" : "fixed"} disabled={disabled}
        options={[{ value: "fixed", label: "Ends after 90 days" }, { value: "renew", label: "Stays while used" }]}
        onValueChange={v => change({ ...value, renews: v === "renew" })} />
    </label>
    <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
      {value.renews && <p>Use at least once every 90 days. Pair again after one year.</p>}
      {readOnly ? <p>This agent can read what you see. It cannot make changes or spend credits.</p> : <>
        <p>“Ask me” requires approval in Canon except for actions an admin has given their own rule. If you lose admin access, “Run without asking” switches to “Ask me” with the same exceptions.</p>
        <p>The older fullstackgtm CLI needs “Run without asking” to write to a CRM.</p>
        {policy && Object.keys(policy.overrides).length > 0 && <>
          <p>These actions keep their own rules.</p>
          <ul>{Object.entries(policy.overrides).map(([key, mode]) => <li key={key} className="break-words">{actionLabel(key)} · {modes[mode]}</li>)}</ul>
        </>}
        <Link className="underline" href="/dashboard/settings/approvals">Review approval rules</Link>
      </>}
    </div>
  </fieldset>;
}
