"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery } from "convex/react";
import { CheckCircle2, KeyRound, Loader2 } from "lucide-react";
import { LoadingRows } from "@/components/dashboard";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { api } from "../../../../convex/_generated/api";
import { OWN_KEY_PROVIDERS } from "../../../../engine/src/ownKey";

const PROVIDERS = Object.values(OWN_KEY_PROVIDERS);
const PLANS = { chatgpt: "ChatGPT", claude: "Claude" };

/** A link per provider, as in "OpenAI, Anthropic or OpenRouter". */
const links = (to: "keys" | "limits") => PROVIDERS.map((p, i) => (
  <span key={p.name}>{i === 0 ? "" : i === PROVIDERS.length - 1 ? " or " : ", "}<a href={p[to]} target="_blank" rel="noreferrer" className="underline">{p.name}</a></span>
));

/** A person's own API key (convex/aiKey.ts): what it costs, what it runs, and what still needs a ChatGPT plan. The key is tried before it is saved and never shown again. */
export function AiKeyConnect() {
  const status = useQuery(api.aiKey.status);
  const { session, busy, run } = useViewerTask();
  const toast = viewerToast(session);
  const [key, setKey] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [problem, setProblem] = useState("");

  if (status === undefined) return <LoadingRows count={2} height="h-24" />;
  if (status === null) return null;
  const { saved, behind } = status;

  function save() {
    setProblem("");
    void run((client) => client.action(api.aiKeyActions.save, { key }), ({ provider }) => {
      setKey("");
      setReplacing(false);
      void toast.success(`Your ${OWN_KEY_PROVIDERS[provider].name} key works and is saved`);
    }, (cause) => { setProblem(getErrorMessage(cause)); });
  }
  function change(work: Parameters<typeof run<null>>[0], done: string) {
    void run(work, () => { void toast.success(done); }, (cause) => { void toast.error(getErrorMessage(cause)); });
  }

  return (
    <section className="max-w-2xl rounded-xl border border-border bg-card p-6" data-testid="ai-key">
      <div className="flex items-center gap-2">
        <KeyRound className="h-5 w-5 text-muted-foreground" />
        <h2 className="text-lg font-semibold">Use your own AI key</h2>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        For when you have no ChatGPT or Claude plan. Canon uses your key only when you press a button that says so, and nobody else in your workspace can use it.
      </p>
      <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">
        <li><span className="font-medium">It costs you money each time.</span> The provider bills you for what Canon runs on the key. Set a spending limit first at {links("limits")}.</li>
        <li>With it Canon suggests who you sell to, reads company websites, drafts emails and answers, suggests meeting questions and answers in Ask Canon. The websites, records and messages it needs for that go to your key&apos;s provider.</li>
        <li>Searching the web for companies and buyers still needs a ChatGPT plan or a data source key. Work that runs by itself needs a ChatGPT plan: agents, signals, AI fields and suggestions from your messages.</li>
      </ul>
      <div className="mt-5 space-y-4 border-t border-border pt-5">
        {saved && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="flex items-center gap-2 text-sm">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-primary" />
              {OWN_KEY_PROVIDERS[saved.provider].name} key ending in {saved.last4} · Canon runs {OWN_KEY_PROVIDERS[saved.provider].model} on it
            </span>
            <span className="flex gap-2">
              {!replacing && <Button variant="outline" disabled={busy} onClick={() => setReplacing(true)}>Replace</Button>}
              <Button variant="outline" disabled={busy} onClick={() => change((client) => client.mutation(api.aiKey.remove, {}), "Key removed")}>Remove</Button>
            </span>
          </div>
        )}
        {saved && behind && (
          <p className="text-sm">
            Your {PLANS[behind]} plan comes first, also while it waits for a sign-in, so Canon isn&apos;t using this key.{" "}
            <button type="button" className="underline underline-offset-2 disabled:opacity-50" disabled={busy}
              onClick={() => change((client) => behind === "claude" ? client.mutation(api.claudeAuth.disconnect, {}) : client.mutation(api.chatgptAuth.disconnect, {}), `${PLANS[behind]} disconnected`)}>
              Disconnect {PLANS[behind]} and use this key
            </button>
          </p>
        )}
        {(!saved || replacing) && (
          <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); save(); }}>
            <label htmlFor="ai-key-input" className="block text-sm font-medium">Your API key</label>
            <Input id="ai-key-input" type="password" autoComplete="off" spellCheck={false} required disabled={busy} value={key}
              onChange={(event) => { setKey(event.target.value); setProblem(""); }} aria-invalid={Boolean(problem)} aria-describedby={problem ? "ai-key-problem" : undefined} />
            {problem && <p id="ai-key-problem" role="alert" className="text-sm text-destructive">{problem}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy || !key.trim()}>{busy && <Loader2 className="animate-spin" />}{busy ? "Trying the key" : "Save key"}</Button>
              {replacing && <Button type="button" variant="outline" disabled={busy} onClick={() => { setReplacing(false); setKey(""); setProblem(""); }}>Keep the old key</Button>}
            </div>
            <p className="text-sm text-muted-foreground">Make a key at {links("keys")}. Canon tries it with one very small request, then stores it encrypted and never shows it again.</p>
          </form>
        )}
        {saved && !behind && <p className="text-sm text-muted-foreground"><Link href="/dashboard/home" className="underline underline-offset-2">Back to Home</Link></p>}
      </div>
    </section>
  );
}
