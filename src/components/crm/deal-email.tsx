"use client";

import { useEffect, useRef, useState, type ComponentProps } from "react";
import { useQuery } from "convex/react";
import { Loader2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { DealPeople } from "../../../convex/dealCommittee";
import type { AttachedFile } from "../../../convex/dealEmails";
import { CC_MAX, proposalStages, readCc } from "../../../convex/lib/email/deal";
import type { Pipeline } from "../../../convex/lib/pipelines";
import { RecordLink } from "@/components/records/record-context";
import { btn } from "@/components/records/record-parts";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { SelectField } from "@/components/ui/select";
import { localDay } from "@/lib/my-tasks";
import { useReplies } from "./buyer-replies";
import { ComposeEmail } from "./compose-email";
import { announceDealEmail } from "./email-extras";
import { useEmailFiles } from "./email-files";
import { CopyList } from "./email-parts";
import { LogActivity } from "./log-activity";
import type { Asked } from "./write-to";
import type { PageAction } from "../../../recipes";

/** An email whose sender said it never went, to write again. */
export type Restored = { contactId: string; subject: string; body: string; cc: string[]; files: AttachedFile[] };
/** Where the deal can go from here, or null for someone who can't move it. */
export type StageMove = { stage: string | null; pipelines: readonly Pipeline[]; move: (stage: string) => Promise<{ problem: string | null }> };

const ACTIONS: readonly PageAction[] = [{ id: "saveDraft", label: "Save to drafts", runs: "kernel.saveGmailDraft" }, { id: "send", label: "Send", runs: "kernel.sendEmail" }];
const card = "border border-border bg-card p-4 text-sm";
const nextWeek = () => { const day = new Date(); day.setDate(day.getDate() + 7); return localDay(day); };

type Person = { id: string; name: string; title: string | null; email: string | null };
/** Who a deal's email can go to: the people on it first, then the rest of its company. */
function peopleOf(data: DealPeople): Person[] {
  const members = data.members.map((m) => ({ id: m.contactId, name: m.name, title: m.title, email: m.email }));
  const on = new Set(members.map((m) => m.id));
  return [...members, ...data.companyPeople.filter((p) => !on.has(p.id)).map((p) => ({ id: p.id, name: p.fullName, title: p.title ?? null, email: p.email ?? null }))];
}

/**
 * Write to a buyer from their deal: the same message box as on a person's page (ComposeEmail), with people in copy and
 * PDFs. Once it is out it offers the stage that means a proposal is out, and a day to follow up; both can be left.
 */
export function DealEmail({ dealId, companyId, stages, restored, asked, onWriting, onClose }: { dealId: string; companyId?: string | null; stages: StageMove | null; restored?: Restored; /** The person to write to, as asked for elsewhere on the page. */ asked?: Asked; /** Who the message in the box is to, for the page to know; null while there is none. */ onWriting?: (contactId: string | null) => void; onClose: () => void }) {
  const { session } = useViewerTask();
  const [people, setPeople] = useState<Person[] | "failed">();
  const [picked, setTo] = useState(asked?.contactId ?? restored?.contactId ?? "");
  const [cc, setCc] = useState<string[]>(restored?.cc ?? []);
  const [typing, setTyping] = useState("");
  const files = useEmailFiles({ dealId }, restored?.files);
  const [sent, setSent] = useState<{ subject: string; to: Person } | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    void session.run((client) => client.action(api.dealCommittee.forDeal, { streamId: dealId }), (data) => { if (live) setPeople(data ? peopleOf(data) : []); }, () => { if (live) setPeople("failed"); });
    return () => { live = false; };
  }, [session, dealId, round]);

  // Someone asked for by name is never swapped for another.
  const to = Array.isArray(people) ? people.find((p) => p.id === picked) ?? (picked && picked === asked?.contactId ? undefined : people.find((p) => p.email) ?? people[0]) : undefined;
  const writing = sent ? null : to?.id ?? null;
  useEffect(() => { onWriting?.(writing); return () => onWriting?.(null); }, [onWriting, writing]);

  if (people === undefined) return <p className={card} role="status">Loading the people on this deal…</p>;
  if (people === "failed") return <p className={card}>Canon couldn’t load the people on this deal. <button type="button" className="underline" onClick={() => { setPeople(undefined); setRound((n) => n + 1); }}>Try again</button></p>;
  if (!to && people.length) return <p className={card} data-testid="deal-email-elsewhere">They aren’t on this deal or at its company. <RecordLink object="contact" id={picked} className="underline underline-offset-2">Write to them from their own page</RecordLink></p>;
  if (!to) return <p className={card} data-testid="deal-email-nobody">There is nobody to write to yet. {companyId ? "Add a person to this deal, or to its company, and come back here." : "Link the deal to a company, or add a person to it, and come back here."}</p>;

  if (sent) return <AfterSending key={round} dealId={dealId} companyId={companyId} sent={sent} stages={stages} onDone={() => { setSent(null); onClose(); }} />;

  // An address typed and not added yet goes too: it is never dropped without a word.
  const copied = readCc([...cc, typing], to.email);
  const clear = () => { setCc([]); setTyping(""); files.clear(); };
  return (
    <div className="grid gap-2" data-testid="deal-email">
      {people.length > 1 && (
        <div className="grid grid-cols-[4rem_minmax(0,1fr)] items-center gap-2 text-sm">
          <span className="text-muted-foreground">Write to</span>
          <SelectField aria-label="Write to" className="w-full" value={to.id} onValueChange={setTo}
            options={people.map((p) => ({ value: p.id, label: [p.name, p.title, !p.email && "no email address"].filter(Boolean).join(" · ") }))} />
        </div>
      )}
      <AnswerOrWrite contactId={to.id} name={to.name} accountId={null} email={to.email} mayFillEmail={false} onFound={() => undefined} actions={ACTIONS} ctx={{ "contact.email": Boolean(to.email) }} title={`Email ${to.name}`} start={restored} restored={restored?.contactId === to.id ? restored : undefined} about={asked?.contactId === to.id ? asked.about : undefined}
        deal={{
          id: dealId, cc: copied.cc ?? [], files, held: copied.problem ?? null,
          copy: (label) => <Copied label={label} cc={cc} typing={typing} people={people.filter((p) => p.id !== to.id)} onCc={setCc} onTyping={setTyping} />,
          onSent: (subject) => { clear(); setSent({ subject, to }); setRound((n) => n + 1); announceDealEmail(session); },
          onDrafted: clear,
        }} />
      {!to.email && <p className="text-sm"><RecordLink object="contact" id={to.id} className="underline underline-offset-2">Open {to.name} to add an address</RecordLink></p>}
    </div>
  );
}

/** The message box, with the reply of theirs that waits, if one does: from a deal too, what is written then answers it. */
function AnswerOrWrite(props: ComponentProps<typeof ComposeEmail>) {
  const { rows } = useReplies(props.contactId);
  return <ComposeEmail {...props} reply={rows.find((r) => r.wrote)} />;
}

/** Who is in copy: the deal's and company's people and teammates as suggestions, or any address. */
function Copied({ label, cc, typing, people, onCc, onTyping }: { label: string; cc: string[]; typing: string; people: readonly Person[]; onCc: (cc: string[]) => void; onTyping: (text: string) => void }) {
  const team = useQuery(api.users.list, {});
  const known = new Map([
    ...(team ?? []).flatMap((u) => (u.email && u.isActive !== false ? [[u.email.toLowerCase(), `${u.name}, your team`] as const] : [])),
    ...people.flatMap((p) => (p.email ? [[p.email.toLowerCase(), p.name] as const] : [])),
  ]);
  const add = (text: string) => {
    const { cc: next } = readCc([...cc, text], null);
    if (!text.trim() || !next) return;
    onCc(next);
    onTyping("");
  };
  return <>
    <label htmlFor="deal-email-cc" className="self-start pt-1.5 text-muted-foreground">{label}</label>
    <div className="min-w-0 space-y-1">
      <CopyList cc={cc} nameOf={(address) => known.get(address)} onOut={(address) => onCc(cc.filter((a) => a !== address))} />
      {cc.length < CC_MAX && <div className="flex gap-2">
        <input id="deal-email-cc" type="text" inputMode="email" autoComplete="off" list="deal-email-known" value={typing} placeholder="A colleague or second contact (optional)"
          onChange={(e) => { const text = e.target.value; if (known.has(text.trim().toLowerCase()) && !cc.includes(text.trim().toLowerCase())) add(text); else onTyping(text); }}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); add(typing); } }}
          className="min-w-0 flex-1 border border-input bg-background px-2 py-1.5 text-sm" />
        <datalist id="deal-email-known">{[...known].filter(([address]) => !cc.includes(address)).map(([address, name]) => <option key={address} value={address}>{name}</option>)}</datalist>
        {typing.trim() && <button type="button" className={btn} onClick={() => add(typing)}>Add</button>}
      </div>}
    </div>
  </>;
}

/** The email is out: where the deal stands now and when to come back to it, each an offer. */
function AfterSending({ dealId, companyId, sent, stages, onDone }: { dealId: string; companyId?: string | null; sent: { subject: string; to: Person }; stages: StageMove | null; onDone: () => void }) {
  const { busy, run } = useViewerTask();
  const { mine: permissions } = useViewerSnapshot();
  // The box was taller than this, so what follows it could be out of view.
  const top = useRef<HTMLElement>(null);
  useEffect(() => { top.current?.scrollIntoView({ block: "center" }); }, []);
  // As the deal stood when the email went, so moving it doesn't take the offer away before it says so.
  const [{ suggested, later }] = useState(() => (stages ? proposalStages(stages.pipelines, stages.stage) : { suggested: null, later: [] }));
  const [stage, setStage] = useState(suggested ?? "");
  const [moved, setMoved] = useState<string | null>(null);
  const [task, setTask] = useState<string | null>(null);
  const labelOf = (value: string) => later.find((s) => s.value === value)?.label ?? value;
  const move = () => void run((client) => client.step(() => stages!.move(stage)), ({ problem }) => { if (!problem) setMoved(stage); });
  return (
    <section ref={top} className={card} aria-label="What happens next" data-testid="deal-email-next">
      <h2 className="font-medium">“{sent.subject}” is on this deal. What happens next?</h2>
      <div className="mt-3 space-y-4">
        {later.length > 0 && (moved ? <p role="status">{stages?.stage === moved ? `The deal is in ${labelOf(moved)} now.` : `The deal moves to ${labelOf(moved)} once that change is saved and approved.`}</p> : (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">If this was your proposal, move the deal to</span>
            <SelectField aria-label="Stage" value={stage} onValueChange={setStage} options={[...(suggested ? [] : [{ value: "", label: "Pick a stage" }]), ...later]} />
            <button type="button" className={btn} disabled={busy || !stage} onClick={move} data-testid="deal-email-move">{busy && <Loader2 className="h-3 w-3 animate-spin" />}Move</button>
          </div>
        ))}
        {task ? <p role="status">You follow up on {new Date(`${task}T00:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}. It is on this deal, and on Home that day.</p>
          : permissions?.objects.task?.create && <LogActivity targets={[{ object: "deal", id: dealId }, ...(companyId ? [{ object: "account" as const, id: companyId }] : [])]} contacts={[{ id: sent.to.id, fullName: sent.to.name }]}
            onLogged={({ values }) => setTask(String(values.dueDate ?? "") || localDay())}
            composer={{ draftKey: `after-email:${dealId}`, controls: [{ kind: "task", label: "Set a day to follow up", disabled: false }], due: nextWeek, contactId: sent.to.id, text: `Follow up on “${sent.subject}”`.slice(0, 200) }} />}
        <button type="button" className={btn} onClick={onDone}>{moved || task ? "Done" : "Not now"}</button>
      </div>
    </section>
  );
}
