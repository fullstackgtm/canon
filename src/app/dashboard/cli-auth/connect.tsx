"use client";

/** Connecting an assistant to an own install by signing in: how to, and the page where a member approves one. */
import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { AlertTriangle, Loader2, ShieldCheck, ShieldX } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { answerAddress, isLoopbackHost, unpackRequest, type ConnectionRequest } from "../../../../convex/lib/agents/connect";
import { pairingLabel } from "../../../../convex/lib/agents/attribution";
import { can } from "../../../../convex/lib/capabilities";
import { CopyButton } from "@/components/shell/copy-button";
import { useOrigin } from "@/components/shell/agent-onboarding";
import { agentClients, starterPrompt } from "@/lib/agentOnboarding";
import { cn, getErrorMessage } from "@/lib/utils";
import { AccessChoices, defaults, type Choices } from "./access-choices";

const card = "max-w-xl rounded-xl border border-border bg-card p-4 sm:p-6";

/** Where Approve sends the browser, in words a person can check. */
function destination(redirectUri: string): { place: string; local: boolean } {
  const url = new URL(redirectUri);
  if (url.protocol === "cursor:") return { place: "the Cursor app on this computer", local: true };
  return isLoopbackHost(url.hostname) ? { place: `an app on this computer (${url.host})`, local: true } : { place: url.host, local: false };
}

export function ReviewConnection({ packed }: { packed: string }) {
  const request = unpackRequest(packed);
  if (request) return <Review request={request} />;
  return <section className={card}>
    <h2 className="text-sm font-medium">This link is not complete</h2>
    <p className="mt-1 text-sm text-muted-foreground">Go back to your assistant and connect Canon again. Nothing was shared.</p>
  </section>;
}

function Review({ request }: { request: ConnectionRequest }) {
  const me = useQuery(api.users.me);
  const approve = useMutation(api.cliAuth.approveConnection);
  const [choices, change] = useState<Choices>({ ...defaults, renews: true });
  const [state, setState] = useState<"asking" | "saving" | "approved" | "denied">("asking");
  const [error, setError] = useState("");
  const name = pairingLabel(request.name);
  const { place, local } = destination(request.redirectUri);
  const answer = (value: { code: string } | { error: "access_denied" }) => window.location.assign(answerAddress(request, window.location.origin, value));

  async function connect() {
    setState("saving");
    setError("");
    try {
      const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      const code = hex(crypto.getRandomValues(new Uint8Array(32)));
      const codeHash = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code))));
      const { clientHash, redirectUri, codeChallenge } = request;
      await approve({ ...choices, name, codeHash, clientHash, redirectUri, codeChallenge });
      setState("approved");
      answer({ code });
    } catch (cause) {
      setState("asking");
      setError(getErrorMessage(cause));
    }
  }
  function refuse() {
    setState("denied");
    answer({ error: "access_denied" });
  }

  if (state === "approved" || state === "denied") return <section className={cn(card, "flex items-start gap-2 text-sm")}>
    {state === "approved" ? <ShieldCheck className="size-5 shrink-0 text-primary" /> : <ShieldX className="size-5 shrink-0 text-destructive" />}
    <p role="status">{state === "approved" ? `Approved. Go back to ${local ? "your assistant" : place} to finish.` : "Not connected. Nothing was shared."}</p>
  </section>;

  const allowed = me && can(me, "tokens.manage");
  const saving = state === "saving";
  return <section className={card}>
    <h2 className="text-base font-medium break-words">Connect <bdi>{name === "unknown device" ? "an app" : name}</bdi> to Canon?</h2>
    <div className="mt-3 flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/15 p-3 text-sm sm:p-4">
      <AlertTriangle className="mt-0.5 size-5 shrink-0 text-warning" />
      <div className="min-w-0 space-y-1 break-words">
        <p>The app gave this name itself. Canon can&apos;t check it.</p>
        <p>If you approve, Canon sends you to <strong className="font-medium [overflow-wrap:anywhere]">{place}</strong>.</p>
        <p>Approve only if you started this yourself just now.</p>
      </div>
    </div>
    {me === undefined ? <p role="status" className="mt-4 text-sm text-muted-foreground">Loading…</p>
      : allowed ? <div className="mt-4 space-y-3">
        <p className="text-sm">It will act as {me.name}, with your role. You can change or end this here at any time.</p>
        <AccessChoices value={choices} change={change} disabled={saving} />
      </div>
      : <p className="mt-4 text-sm">Your role can&apos;t connect agents. Ask a workspace admin to give you a role that can, then connect again.</p>}
    {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
    <div className="mt-4 flex flex-wrap gap-2">
      {allowed && <button type="button" disabled={saving} onClick={() => void connect()} className="inline-flex min-h-10 items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">
        {saving && <Loader2 className="size-4 animate-spin" />}Approve
      </button>}
      <button type="button" disabled={saving} onClick={refuse} className="min-h-10 rounded-lg border border-border px-4 py-2 text-sm disabled:opacity-50">Don&apos;t connect</button>
    </div>
  </section>;
}

/** The steps for each assistant, then the prompt that starts the work. */
export function ConnectAssistant() {
  const origin = useOrigin();
  const clients = agentClients(origin);
  const [chosen, choose] = useState(clients[0]!.id);
  const client = clients.find((c) => c.id === chosen) ?? clients[0]!;
  return <section className={cn(card, "text-sm")} aria-labelledby="connect-assistant">
    <h2 id="connect-assistant" className="font-medium">Connect your assistant</h2>
    <p className="mt-1 text-muted-foreground">Work in Canon from Claude, ChatGPT, Codex or Cursor. It acts as you, and you approve it here.</p>
    {clients.length > 1 && <div role="group" aria-label="Assistant" className="mt-3 flex flex-wrap gap-1">
      {clients.map((c) => <button key={c.id} type="button" aria-pressed={c.id === client.id} onClick={() => choose(c.id)}
        className={cn("min-h-9 rounded-md px-2.5 py-1", c.id === client.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")}>{c.label}</button>)}
    </div>}
    <ol className="mt-3 space-y-3">
      {client.steps.map((step) => <li key={step.text}>
        <p className="break-words">{step.text}</p>
        {step.code && <div className="mt-1 flex items-start gap-2">
          <pre className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-muted/40 px-3 py-2 font-mono text-xs">{step.code}</pre>
          <CopyButton text={step.code} />
        </div>}
      </li>)}
    </ol>
    <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border pt-3">
      <p className="text-muted-foreground">Then paste this into it to get started:</p>
      <CopyButton text={starterPrompt(origin)} label="Copy the first prompt" />
    </div>
  </section>;
}
