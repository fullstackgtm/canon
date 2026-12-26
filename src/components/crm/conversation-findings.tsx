"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import { useClickPlan } from "@/lib/use-click-plan";
import { useViewerTask } from "@/components/shell/use-viewer-task";

export type Findings = NonNullable<FunctionReturnType<typeof api.conversationExtract.findings>>;

/** The one page that lists what the caller's conversations suggest (app/dashboard/conversations/page.tsx). */
export const REVIEW_HREF = "/dashboard/conversations";

export const useFindings = () => useOptionalQuery(api.conversationExtract.findings, {});

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const list = (parts: string[]) => (parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`);
export const countsOf = (n: { companies: number; people: number; deals: number }) => list([
  ...(n.companies ? [plural(n.companies, "company", "companies")] : []),
  ...(n.people ? [plural(n.people, "person", "people")] : []),
  ...(n.deals ? [plural(n.deals, "deal", "deals")] : []),
]);

/** What waits for the caller to accept; deals only for those who may create them. */
export const waitingOf = (f: Findings) => ({ ...f.found, deals: f.canCreateDeals ? f.found.deals : 0 });

/** Conversations one press has Claude look through. Pressing again takes the next ones. */
const PER_PRESS = 10;

/** Have the person's own Claude plan look through their next conversations, for as long as this stays on screen. */
function LookThrough({ left, many }: { left: number; many: (n: number) => string }) {
  const { session, busy, run } = useViewerTask();
  const toast = viewerToast(session);
  const [at, setAt] = useState<{ done: number; of: number } | null>(null);
  const shown = useRef(true);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  const next = Math.min(PER_PRESS, left);
  const press = () => {
    let done = 0, failed = 0;
    setAt({ done, of: next });
    void run(async (client) => {
      while (done + failed < next && shown.current && session.isActive()) {
        const { came } = await client.action(api.conversationExtractActions.readNext, {});
        if (came === "none") break;
        if (came === "read") done++;
        else failed++;
        setAt({ done: done + failed, of: next });
      }
    }, () => {
      setAt(null);
      if (failed) void toast.error(`${done ? `Claude looked through ${many(done)}, but gave` : "Claude gave"} no usable answer for ${many(failed)}. Press again to retry.`);
      else if (done) void toast.success(`Claude looked through ${many(done)}`);
    }, (cause) => {
      setAt(null);
      void toast.error(`${done ? `Claude looked through ${many(done)}, then stopped. ` : ""}${getErrorMessage(cause)}`);
    });
  };
  if (!left && !at) return null;
  return (
    <div className="space-y-2" data-testid="claude-look-through">
      {at ? <p role="status">Claude is looking through your conversations: {at.done} of {at.of} done. It stops if you leave this page.</p> : (
        <p>Claude can look through {many(left)} for what a list can&apos;t show, such as open deals and next steps. It uses your Claude plan, and only when you press.</p>
      )}
      <button type="button" disabled={busy} onClick={press} className="rounded-lg border border-input px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50">
        {at ? "Looking through…" : `Look through ${next === left ? many(next) : `the latest ${next}`} with Claude`}
      </button>
    </div>
  );
}

/**
 * What came of letting Canon read messages, in sentences: what it found, what it is still looking through, and why
 * anything was not. Without a plan that is the people in the person's email; with only Claude, also a button that has
 * it look through some; with ChatGPT, all of it by itself. `children` sits below (the plan sign-in where it is
 * needed). The count of suggestions and the link to them are left out on their own page, whose list says both.
 */
export function FindingsText({ findings: f, review = true, children }: { findings: Findings; review?: boolean; children?: ReactNode }) {
  const { session, busy, run } = useViewerTask();
  const toast = viewerToast(session);
  const { plan, offersClaude, loading } = useClickPlan();
  const claude = !f.connected && plan === "claude";
  const email = f.channels.includes("email"), linkedin = f.channels.includes("linkedin");
  const many = (n: number) => `${n > f.countMax ? `${f.countMax}+` : n.toLocaleString()} ${n === 1 ? "conversation" : "conversations"}`;
  const waiting = countsOf(waitingOf(f));
  const held = f.canCreateDeals ? 0 : f.found.deals;
  const working = f.reading || f.stopped || f.queued > 0;
  return (
    <div className="space-y-2 text-sm" data-testid="conversation-findings">
      {waiting && review && (
        <p>
          <span className="font-medium">Your messages suggest {f.foundMore ? "at least " : ""}{waiting}.</span>{" "}
          <Link href={REVIEW_HREF} className="inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline">Review them <ArrowRight className="size-3.5" /></Link>
        </p>
      )}
      {held > 0 && <p className="text-muted-foreground">{plural(held, "deal needs", "deals need")} an admin or manager to create {held === 1 ? "it" : "them"}.</p>}
      {!f.connected && email && (f.listed || !working) && (
        <p>{f.listed
          ? "Canon lists people who wrote to you by email and whom you or your team wrote to. It can't tell a buyer from a supplier, so pick the ones you sell to."
          : f.reviewed ? "Nothing is waiting for you. People you start writing back and forth with by email show up here."
          : "Canon found no one new you've written back and forth with by email. New people show up here once you both write."}</p>
      )}
      {claude && <LookThrough left={f.pressable} many={many} />}
      {claude && f.pressGaveUp > 0 && <p className="text-muted-foreground">Claude didn&apos;t answer for some conversations after several tries. Canon offers them again when they get a new message.</p>}
      {!f.connected && !claude && !loading && (
        <p className="text-muted-foreground">
          {email ? `With your ${offersClaude ? "ChatGPT or Claude" : "ChatGPT"} plan, Canon also looks for open deals and next steps${linkedin ? ", and through your LinkedIn messages" : ""}.`
            : `Suggestions from LinkedIn need your ${offersClaude ? "ChatGPT or Claude" : "ChatGPT"} plan. Without one, your messages still show on people's pages.`}{" "}
          {!children && <><Link href="/dashboard/integrations/chatgpt" className="text-primary underline-offset-2 hover:underline">Connect ChatGPT</Link>{offersClaude && <> or <Link href="/dashboard/integrations/claude" className="text-primary underline-offset-2 hover:underline">Claude</Link></>}</>}
        </p>
      )}
      {f.reading && <p className="text-muted-foreground">Canon is still reading your last 90 days{f.conversations > 0 ? `: ${many(f.conversations)} so far` : ""}.</p>}
      {f.stopped && <p>Canon stopped before the end of your last 90 days. It carries on within a day; if it doesn&apos;t, <Link href="/dashboard/integrations" className="text-primary underline-offset-2 hover:underline">check the account&apos;s connection</Link>.</p>}
      {f.queued > 0 && (f.connected || (email && !claude)) && (
        <p className="text-muted-foreground">
          {f.limitedUntil
            ? `Your ChatGPT plan's limit is used up. Canon tries again after ${new Date(f.limitedUntil).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}; ${many(f.queued)} left.`
            : `${many(f.queued)} still to look through.`}
        </p>
      )}
      {f.connected && f.failed > 0 && (
        <p>
          ChatGPT didn&apos;t answer for {many(f.failed)}. {f.gaveUp < f.failed && "Canon tries again on its own. "}
          <button type="button" disabled={busy} className="text-primary underline-offset-2 hover:underline disabled:opacity-50"
            onClick={() => void run((client) => client.mutation(api.conversationExtract.retry, {}), () => { void toast.success("Trying again"); }, (cause) => { void toast.error(getErrorMessage(cause)); })}>Try again now</button>
        </p>
      )}
      {f.connected && !f.failed && !working && !waiting && !held && (
        <p className="text-muted-foreground">
          {f.reviewed ? "Nothing is waiting for you. New messages are looked through as they arrive."
            : f.conversations === 0 ? "Canon found no messages with anyone outside your team in the last 90 days. New ones are looked through as they arrive."
            : `Canon looked through ${many(f.conversations)} and found no one new and no open sale to suggest. New messages are looked through as they arrive.`}
        </p>
      )}
      {children}
    </div>
  );
}

/** Home's block: while the first read runs and for a few days after, then only when something waits or is stuck. Conversations a plan could still look through are said on their own page, not here for good. */
export function HomeFindings() {
  const f = useFindings();
  if (!f || !(f.recent && !f.reviewed) && !countsOf(waitingOf(f)) && !(f.connected ? f.gaveUp : f.noPlan)) return null;
  return (
    <section aria-label="From your messages" className="border border-border bg-card p-4">
      <h2 className="mb-2 text-sm font-medium">From your messages</h2>
      <FindingsText findings={f} />
    </section>
  );
}
