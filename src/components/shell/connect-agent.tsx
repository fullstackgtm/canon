"use client";

import { useState, type ComponentType } from "react";
import { agentClients, starterPrompt } from "@/lib/agentOnboarding";
import { cn } from "@/lib/utils";
import { useOrigin } from "./agent-onboarding";

/** The steps for each agent, then the prompt that starts the work. /connect shows it signed out, so each page brings its own copy button. */
export function ConnectAgent({ Copy }: { Copy: ComponentType<{ text: string; label?: string }> }) {
  const origin = useOrigin();
  const clients = agentClients(origin);
  const [chosen, choose] = useState(clients[0]!.id);
  const client = clients.find((c) => c.id === chosen) ?? clients[0]!;
  return <section className={"max-w-xl rounded-xl border border-border bg-card p-4 text-sm sm:p-6"} aria-labelledby="connect-agent">
    <h2 id="connect-agent" className="font-medium">Add Canon to your agent</h2>
    <p className="mt-1 text-muted-foreground">Work in Canon from Claude, ChatGPT, Codex or Cursor. It acts as you, and you approve it in your browser.</p>
    {clients.length > 1 && <div role="group" aria-label="Agent" className="mt-3 flex flex-wrap gap-1">
      {clients.map((c) => <button key={c.id} type="button" aria-pressed={c.id === client.id} onClick={() => choose(c.id)}
        className={cn("min-h-9 rounded-md px-2.5 py-1", c.id === client.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")}>{c.label}</button>)}
    </div>}
    <ol className="mt-3 space-y-3">
      {client.steps.map((step) => <li key={step.text}>
        <p className="break-words">{step.text}</p>
        {step.code && <div className="mt-1 flex items-start gap-2">
          <pre className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-muted/40 px-3 py-2 font-mono text-xs">{step.code}</pre>
          <Copy text={step.code} />
        </div>}
      </li>)}
    </ol>
    <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border pt-3">
      <p className="text-muted-foreground">Then paste this into it to get started:</p>
      <Copy text={starterPrompt(origin)} label="Copy the first prompt" />
    </div>
  </section>;
}
