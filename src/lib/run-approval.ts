/** What became of a call the person approved. `waiting`: nothing ran, and it can still be run. `failed`: it will not run again. */
export type ApprovalRun = { status: "ran" } | { status: "waiting" | "failed" | "unknown"; message: string };

/** Approve a held call and run it (src/app/api/approvals/run). It goes on if the page is closed. */
export async function runApproval(id: string, signal?: AbortSignal): Promise<ApprovalRun> {
  try {
    const response = await fetch("/api/approvals/run", { method: "POST", signal, keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) });
    const reply = (await response.json().catch(() => null)) as (ApprovalRun & { error?: string }) | null;
    if (reply?.error) return { status: "waiting", message: reply.error };
    if (response.ok && reply?.status) return reply;
  } catch {
    // The request may have reached Canon.
  }
  return { status: "unknown", message: "Canon did not answer." };
}

/** That, in a sentence for the person. `what` names the call and `who` the agent that asked. */
export function runText(run: ApprovalRun, what: string, who: string): string {
  const why = run.status === "ran" ? "" : /[.!?]$/.test(run.message) ? run.message : `${run.message}.`;
  switch (run.status) {
    case "ran": return `${what}: done.`;
    case "waiting": return `${what}: not run yet. ${why}`;
    case "failed": return `${what}: it did not work. ${why} It will not run again. Ask ${who} to check what changed and send a new request.`;
    case "unknown": return `${what}: ${why} If it is still listed here, it has not run. Otherwise ask ${who} what came of it before anyone sends it again.`;
  }
}
