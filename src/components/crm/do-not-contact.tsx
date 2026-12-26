"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "../../../convex/_generated/api";
import type { PersonRule, PersonRules } from "../../../convex/suppressions";
import type { SuppressionChannel } from "../../../convex/lib/suppressions/domain";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { dayOf } from "@/lib/day-words";
import { localDay } from "@/lib/my-tasks";
import { viewerToast } from "@/lib/viewer-toast";
import { cn } from "@/lib/utils";
import { announceContactRules, useContactRulesChanged } from "./use-may-write";

const ALL: SuppressionChannel[] = ["email", "voice", "linkedin"];
const CHANNEL: Record<SuppressionChannel, string> = { email: "By email", voice: "By phone or text", linkedin: "On LinkedIn" };
const WAY: Record<SuppressionChannel, string> = { email: "by email", voice: "by phone or text", linkedin: "on LinkedIn" };
const listed = (channels: readonly SuppressionChannel[]) => channels.length === ALL.length ? "at all"
  : channels.map((c) => WAY[c]).join(channels.length > 1 ? " or " : "");
const onDay = (at: number) => dayOf(localDay(new Date(at)));

type Person = { id: string; name: string };

function useSettle({ id, name }: Person, onDone?: () => void) {
  const { busy, run, session } = useViewerTask();
  const settled = (said: string): undefined => {
    void viewerToast(session).success(said);
    announceContactRules(session, id);
    onDone?.();
  };
  return {
    busy,
    record: (channels: SuppressionChannel[]) => void run((client) => client.action(api.suppressions.record, { contactId: id, channels }), () => settled(`Saved. Nobody here contacts ${name} ${listed(channels)} from now on.`)),
    release: (seen: number) => void run((client) => client.action(api.suppressions.release, { contactId: id, seen }), () => settled(`Saved. That reply no longer holds ${name} back.`)),
    lift: () => void run((client) => client.action(api.suppressions.liftFor, { contactId: id }), () => settled(`${name} can be contacted again.`)),
  };
}

/** Someone said not to contact them, or not in one way: one press records it for the whole workspace (convex/suppressions.ts record). */
export function DoNotContact({ person, onDone, className, label = "Do not contact" }: { person: Person; onDone?: () => void; className?: string; label?: string }) {
  const { mine } = useViewerSnapshot();
  const [open, setOpen] = useState(false);
  const { busy, record } = useSettle(person, () => { setOpen(false); onDone?.(); });
  if (mine.preview) return null;
  if (!open) return <button type="button" className={cn("view-action", className)} onClick={() => setOpen(true)}>{label}</button>;
  return (
    <div role="group" aria-label={`How not to contact ${person.name}`} className={cn("flex w-full flex-wrap items-center gap-2 border border-border bg-muted/30 p-3 text-sm", className)}>
      <span className="basis-full">{person.name} doesn’t want to be contacted:</span>
      <button type="button" className="view-action view-action-primary" disabled={busy} onClick={() => record(ALL)}>In any way</button>
      {ALL.map((channel) => <button key={channel} type="button" className="view-action" disabled={busy} onClick={() => record([channel])}>{CHANNEL[channel]}</button>)}
      <button type="button" className="view-action" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
    </div>
  );
}

/** Canon read a stop in their reply: whoever is here says whether they meant it. */
export function ConfirmStop({ person, seen, onDone }: { person: Person; /** The latest stop shown here (suppressions.release). */ seen: number; onDone?: () => void }) {
  const { mine } = useViewerSnapshot();
  const { busy, record, release } = useSettle(person, onDone);
  if (mine.preview) return null;
  return (
    <div className="flex flex-wrap gap-2 pt-1">
      <button type="button" className="view-action view-action-primary" disabled={busy} onClick={() => record(ALL)}>Do not contact</button>
      <button type="button" className="view-action" disabled={busy} onClick={() => release(seen)}>They didn’t ask that</button>
    </div>
  );
}

/** What keeps the workspace from contacting this person. Null until known. */
function useContactRules(contactId: string): [PersonRules | "failed" | null, () => void] {
  const session = useViewerSession();
  const [answer, setAnswer] = useState<{ contactId: string; rules: PersonRules | "failed" } | null>(null);
  const read = useCallback(() => void session.run((client) => client.action(api.suppressions.forPerson, { contactId }), (rules) => { setAnswer({ contactId, rules }); }, () => { setAnswer({ contactId, rules: "failed" }); }), [session, contactId]);
  useEffect(read, [read]);
  useContactRulesChanged(contactId, read);
  return [answer?.contactId === contactId ? answer.rules : null, read];
}

/** The rules that say the same, together: one line, not one per channel. */
function grouped(rules: PersonRules["rules"]): Array<PersonRule & { channels: SuppressionChannel[] }> {
  const groups = new Map<string, PersonRule & { channels: SuppressionChannel[] }>();
  for (const channel of ALL) {
    const rule = rules[channel];
    // A failed address is no wish of theirs: the message box says it.
    if (!rule || rule.state === "failed") continue;
    const key = [rule.state, rule.by, rule.domain, onDay(rule.at)].join("|");
    const had = groups.get(key);
    if (had) had.channels.push(channel);
    else groups.set(key, { ...rule, channels: [channel] });
  }
  return [...groups.values()];
}

/** At the top of a person's page: that they are not to be contacted, who recorded it and when, or the way to record it. */
export function ContactRules({ person, onChange }: { person: Person; onChange?: () => void }) {
  const [rules, reload] = useContactRules(person.id);
  const [lifting, setLifting] = useState(false);
  const { busy, lift } = useSettle(person, () => { setLifting(false); onChange?.(); });
  if (rules === null) return null;
  if (rules === "failed") return (
    <div role="alert" className="mb-6 flex flex-wrap items-center gap-2 border border-border p-4 text-sm">
      Couldn’t check whether {person.name} asked not to be contacted. <button type="button" className="view-action" onClick={reload}>Try again</button>
    </div>
  );
  const lines = grouped(rules.rules);
  if (!lines.length) return <div className="mb-4 flex justify-end"><DoNotContact person={person} onDone={onChange} /></div>;
  const held = Math.max(0, ...lines.flatMap((l) => (l.state === "held" ? [l.at] : [])));
  const recorded = lines.some((l) => l.state === "recorded" && !l.domain);
  // What isn't recorded for good yet can still be.
  const open = ALL.some((channel) => rules.rules[channel]?.state !== "recorded");
  return (
    <section aria-label="Do not contact" className="mb-6 grid gap-2 border border-destructive/50 bg-card p-4 text-sm" data-testid="contact-rules">
      {lines.map((l) => (
        <p key={l.state + l.channels.join()} className="break-words">
          {l.state === "held" ? <><strong className="font-medium">{person.name} asked to be left alone.</strong> Canon read it in their reply of {onDay(l.at)}, so nobody here contacts them {listed(l.channels)}. Is that what they meant?</>
            : l.state === "unsubscribed" ? <><strong className="font-medium">{person.name} unsubscribed</strong> on {onDay(l.at)}. Canon sends them nothing by itself. You can still write to them yourself.</>
              : <><strong className="font-medium">Do not contact {person.name} {listed(l.channels)}.</strong> {l.domain && "It covers everyone at their email domain. "}Recorded {l.by && `by ${l.by} `}on {onDay(l.at)}.</>}
        </p>
      ))}
      {held ? <ConfirmStop person={person} seen={held} onDone={onChange} />
        : <div className="flex flex-wrap gap-2">
          {open && <DoNotContact person={person} onDone={onChange} label={recorded ? "Add another way" : "Do not contact"} />}
          {recorded && rules.mayLift && (lifting ? <>
            <span className="self-center">Did {person.name} say you may contact them again?</span>
            <button type="button" className="view-action" disabled={busy} onClick={lift}>Yes, contact them again</button>
            <button type="button" className="view-action" disabled={busy} onClick={() => setLifting(false)}>No, keep it</button>
          </> : <button type="button" className="view-action" onClick={() => setLifting(true)}>Allow contact again</button>)}
        </div>}
      {recorded && !rules.mayLift && <p className="text-xs text-muted-foreground">Only an admin can allow contact again.</p>}
    </section>
  );
}
