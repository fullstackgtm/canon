"use client";

/** Turning search on from where it is missing, on an own install (convex/dataKey.ts): what it needs, what it costs, and what works without it. */
import { useState, type FormEvent } from "react";
import { useQuery } from "convex/react";
import { Loader2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { field, heading, quiet, textLink } from "@/components/crm/add-records/shell";
import { ChatgptConnect } from "@/app/dashboard/integrations/chatgpt-card";
import { useOrigin } from "@/components/shell/agent-onboarding";
import { CopyButton } from "@/components/shell/copy-button";
import { useViewerSession } from "@/components/shell/viewer-session";
import { Button } from "@/components/ui/button";
import { starterPrompt } from "@/lib/agentOnboarding";
import { PLAN_LIMIT } from "@/lib/fill-prefill";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";

const TREG = <a href="https://treg.to" target="_blank" rel="noreferrer" className="text-primary underline underline-offset-2">treg.to</a>;

/** Paste a treg key. Canon runs one real search with it before it saves it, and says here what went wrong. */
export function TregKeyForm({ label = "Turn on search", onSaved }: { label?: string; onSaved?: () => void }) {
  const session = useViewerSession();
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    void session.run((client) => client.action(api.dataKey.save, { key }), ({ busy: later }) => {
      setBusy(false);
      setKey("");
      onSaved?.();
      void viewerToast(session).success(later ? "Key saved. treg is busy right now, so give the first search a few minutes." : "The key works. Search is on.");
    }, (cause) => { setBusy(false); setError(getErrorMessage(cause)); });
  }
  return (
    <form onSubmit={submit} className="mt-3 grid gap-2">
      <label className="grid gap-1 text-sm">
        Your treg key
        <input type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => { setKey(e.target.value); setError(""); }}
          aria-invalid={Boolean(error)} aria-describedby={error ? "treg-key-error" : undefined} className={field} />
      </label>
      {error && <p id="treg-key-error" role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
        <Button type="submit" disabled={busy || !key.trim()} className="h-12 shrink-0 text-base sm:h-9 sm:text-sm">{busy && <Loader2 className="animate-spin" />}{busy ? "Checking the key" : label}</Button>
        <p className="text-sm text-muted-foreground sm:text-xs">Canon tries one free search with it first. It is stored encrypted and never shown again.</p>
      </div>
    </form>
  );
}

/** What treg says it charges. Its own words are in docs/selfhost-integrations.md, with the day they were read. */
export function TregCost() {
  return (
    <ul className={`mt-2 list-disc space-y-1 pl-5 ${quiet}`}>
      <li>treg lists the people search Canon uses as free. Canon tells treg to refuse a search it would charge for.</li>
      <li>treg gives a new account $1.00 of credit once. An account with no credit may have to add some before treg answers.</li>
      <li>Finding work emails and phone numbers costs money at treg. That stays off unless whoever runs this Canon turns it on.</li>
      <li>Canon sends treg what you search for, such as industries, job titles and company names or websites.</li>
    </ul>
  );
}

/** What a search on the person's ChatGPT plan does, and what it sends where. */
export function PlanSearch() {
  return (
    <ul className={`mt-2 list-disc space-y-1 pl-5 ${quiet}`}>
      <li>{PLAN_LIMIT} It looks only when you press, and it uses your plan&apos;s limits.</li>
      <li>ChatGPT gets who you sell to and the public pages Canon reads. Canon checks each company and person against the page, and shows you the sentence.</li>
    </ul>
  );
}

/** For an admin: the data source, for lists longer than a plan reads. */
function TregKey() {
  return (
    <>
      <p className={quiet}>This search runs on treg, a separate data service, and needs a key from it. Sign in at {TREG} with GitHub, Google or an email code, make an API key there and paste it here.</p>
      <TregKeyForm />
      <h3 className={heading}>What it costs</h3>
      <TregCost />
    </>
  );
}

/** Under a search on a plan, for an admin who needs more than it finds. */
export function LargerLists() {
  return <details className="mt-4 text-sm"><summary className="cursor-pointer text-muted-foreground">For larger lists, add a data source</summary><TregKey /></details>;
}

/** Where search is off: the person's ChatGPT plan where it can be connected, and for an admin a treg key. `folded` shows one line until it is asked for. */
export function TurnOnSearch({ folded = false }: { folded?: boolean }) {
  const [open, setOpen] = useState(!folded);
  const ctx = useOptionalQuery(api.addRecords.context);
  if (!open) return <button type="button" className={textLink} onClick={() => setOpen(true)}>Turn on search</button>;
  return (
    <section aria-label="Turn on search">
      <h3 className={heading}>Let Canon find companies and buyers</h3>
      {ctx?.plan ? <>
        <p className={quiet}>Connect your ChatGPT plan and Canon searches the web for companies that fit and the buyers there. You choose who to keep. A Claude plan or your own AI key can&apos;t search the web for Canon.</p>
        <div className="mt-3"><ChatgptConnect /></div>
        <PlanSearch />
        {ctx.mayTurnOn && <LargerLists />}
      </> : ctx?.mayTurnOn && <TregKey />}
      {!folded && <WithoutKey />}
    </section>
  );
}

/** The next step that needs no key: the person's own agent looks, and adds the ones they pick. */
export function WithoutKey() {
  const origin = useOrigin();
  const agents = useQuery(api.agentConnections.mine);
  const prompt = starterPrompt(origin);
  return (
    <>
      <h3 className={heading}>If you have no list</h3>
      <p className={quiet}>Add the companies and people you know by name, website or spreadsheet. If you have none, Claude Code, Codex or Cursor can look on the web for about ten companies and a buyer at each, and add the ones you pick.</p>
      {agents && !agents.connected && <p className={`mt-1 ${quiet}`}>The prompt connects your agent to Canon first.</p>}
      <div className="mt-2"><CopyButton text={prompt} label="Copy the prompt for your agent" /></div>
      <details className="mt-2 text-sm"><summary className="cursor-pointer text-muted-foreground">See the prompt</summary>
        <pre className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap border border-border bg-muted/40 p-3 font-mono text-[11px] leading-relaxed">{prompt}</pre>
      </details>
    </>
  );
}
