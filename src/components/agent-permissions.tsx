"use client";

import Link from "next/link";
import { useQuery } from "convex/react";
import { api } from "../../convex/_generated/api";

const permission = {
  automatic: "runs immediately",
  agent: "the agent can confirm it itself",
  elicitation: "asks in the client or falls back to Canon",
  browser: "waits for your approval in Canon",
};

export function AgentPermissions() {
  const policy = useQuery(api.mcpApprovals.policy);
  return <div className="space-y-1 text-xs leading-relaxed">
    <p>The agent acts with your workspace permissions. It can read records and make routine edits without asking. Risky actions include module writes and exports, applying plans, and changing fields or pipelines.</p>
    {policy ? <>
      <p>Archiving a record · {permission[policy.archive]}<br />Merging accounts · {permission[policy.merge]}</p>
      <p>Other risky actions · {permission[policy.mode]} by default. Action rules can differ. A connection can require stricter review.</p>
      <Link className="underline" href="/dashboard/settings/approvals">Review workspace rules and pending actions</Link>
    </> : <p>Loading approval rules…</p>}
  </div>;
}
