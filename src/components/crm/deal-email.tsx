"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery } from "convex/react";
import { FileText, Loader2, Paperclip, X } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { DealPeople } from "../../../convex/dealCommittee";
import type { AttachedFile } from "../../../convex/dealEmails";
import { CC_MAX, FILE_BYTES_MAX, FILES_MAX, pdfProblem, proposalStages, readCc } from "../../../convex/lib/email/deal";
import type { Pipeline } from "../../../convex/lib/pipelines";
import { RecordLink } from "@/components/records/record-context";
import { btn } from "@/components/records/record-parts";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { SelectField } from "@/components/ui/select";
import { localDay } from "@/lib/my-tasks";
import { getErrorMessage } from "@/lib/utils";
import { ComposeEmail } from "./compose-email";
import { announceDealEmail, fileSize } from "./email-extras";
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
  const [files, setFiles] = useState<AttachedFile[]>(restored?.files ?? []);
  const [attaching, setAttaching] = useState(0);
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
  const held = attaching ? "Wait until the file is attached." : copied.problem ?? null;
  const clear = () => { setCc([]); setTyping(""); setFiles([]); };
  return (
    <div className="grid gap-2" data-testid="deal-email">
      {people.length > 1 && (
        <div className="grid grid-cols-[4rem_minmax(0,1fr)] items-center gap-2 text-sm">
          <span className="text-muted-foreground">Write to</span>
          <SelectField aria-label="Write to" className="w-full" value={to.id} onValueChange={setTo}
            options={people.map((p) => ({ value: p.id, label: [p.name, p.title, !p.email && "no email address"].filter(Boolean).join(" · ") }))} />
        </div>
      )}
      <ComposeEmail contactId={to.id} name={to.name} accountId={null} email={to.email} mayFillEmail={false} onFound={() => undefined} actions={ACTIONS} ctx={{ "contact.email": Boolean(to.email) }} title={`Email ${to.name}`} start={restored} about={asked?.contactId === to.id ? asked.about : undefined}
        deal={{
          id: dealId, cc: copied.cc ?? [], fileIds: files.map((f) => f.id), held,
          copy: <Copied cc={cc} typing={typing} people={people.filter((p) => p.id !== to.id)} onCc={setCc} onTyping={setTyping} />,
          files: (own) => <Files dealId={dealId} files={files} own={own} onFiles={setFiles} onAttaching={(by) => setAttaching((n) => n + by)} />,
          onSent: (subject) => { clear(); setSent({ subject, to }); setRound((n) => n + 1); announceDealEmail(session); },
          onDrafted: clear,
        }} />
      {!to.email && <p className="text-sm"><RecordLink object="contact" id={to.id} className="underline underline-offset-2">Open {to.name} to add an address</RecordLink></p>}
    </div>
  );
}

/** Who is in copy: the deal's and company's people and teammates as suggestions, or any address. */
function Copied({ cc, typing, people, onCc, onTyping }: { cc: string[]; typing: string; people: readonly Person[]; onCc: (cc: string[]) => void; onTyping: (text: string) => void }) {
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
    <label htmlFor="deal-email-cc" className="self-start pt-1.5 text-muted-foreground">Cc</label>
    <div className="min-w-0 space-y-1">
      {cc.length > 0 && <ul className="flex flex-wrap gap-1" aria-label="In copy">
        {cc.map((address) => (
          <li key={address} className="inline-flex max-w-full items-center gap-1 border border-border px-2 py-0.5 text-xs">
            <span className="min-w-0 break-all" title={known.get(address)}>{address}</span>
            <button type="button" aria-label={`Take ${address} out of copy`} onClick={() => onCc(cc.filter((a) => a !== address))} className="p-1 text-muted-foreground hover:text-foreground"><X className="h-3 w-3" /></button>
          </li>
        ))}
      </ul>}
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

/** The PDFs on the email. For their own mail program Canon can't put them on it, and says so. */
function Files({ dealId, files, own, onFiles, onAttaching }: { dealId: string; files: AttachedFile[]; own: boolean; onFiles: (next: (files: AttachedFile[]) => AttachedFile[]) => void; onAttaching: (by: number) => void }) {
  const { busy, run, session } = useViewerTask();
  const [problem, setProblem] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  function attach(file: File) {
    setProblem(null);
    if (files.reduce((sum, f) => sum + f.bytes, file.size) > FILE_BYTES_MAX) { setProblem(`Files on an email can be ${FILE_BYTES_MAX / 1048576} MB together, and ${file.name} takes it over. Send it as a link instead.`); return; }
    onAttaching(1);
    void run(async (client) => {
      const bytes = await client.step(() => file.arrayBuffer());
      const refused = pdfProblem(new Uint8Array(bytes), file.name);
      return refused ? { refused } : { kept: await client.action(api.dealEmails.attach, { dealId, name: file.name, bytes }) };
    }, (out) => {
      onAttaching(-1);
      if ("kept" in out && out.kept) { const { kept } = out; onFiles((was) => [...was, kept]); }
      else setProblem(out.refused ?? null);
    }, (cause) => {
      onAttaching(-1);
      setProblem(getErrorMessage(cause));
    });
  }
  const detach = (file: AttachedFile) => {
    onFiles((was) => was.filter((f) => f.id !== file.id));
    // An unsent file is deleted within a day anyway, so a failure here changes nothing for them.
    void session.run((client) => client.mutation(api.dealEmails.detach, { fileId: file.id }), () => undefined, () => undefined);
  };
  return (
    <div className="space-y-2" data-testid="deal-email-files">
      {files.length > 0 && <ul className="space-y-1" aria-label="Attached files">
        {files.map((file) => (
          <li key={file.id} className="flex items-center gap-2 border border-border px-2 py-1 text-sm">
            <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden /> <span className="min-w-0 break-all">{file.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{fileSize(file.bytes)}</span>
            <button type="button" aria-label={`Remove ${file.name}`} onClick={() => detach(file)} className="ml-auto p-1 text-muted-foreground hover:text-foreground"><X className="h-3.5 w-3.5" /></button>
          </li>
        ))}
      </ul>}
      {own && <p className="text-xs text-muted-foreground">{files.length ? <><span className="font-medium text-foreground">Attach {files.length > 1 ? "these files" : files[0].name} in your mail program too.</span> Canon can’t put {files.length > 1 ? "them" : "it"} on the email from here; it keeps {files.length > 1 ? "copies" : "a copy"} on the deal once you say you sent it.</>
        : "Sending a file? You have to attach it in your mail program. Add it here as well to keep a copy on the deal."} Your mail program adds its own signature.</p>}
      <div className="flex flex-wrap items-center gap-2">
        {files.length < FILES_MAX && <button type="button" className={btn} disabled={busy} onClick={() => picker.current?.click()} data-testid="deal-email-attach">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Paperclip className="h-3.5 w-3.5" />} {busy ? "Attaching…" : own ? "Keep a copy of the PDF" : "Attach a PDF"}
        </button>}
        <input ref={picker} type="file" accept="application/pdf,.pdf" className="hidden" aria-label="PDF to attach" onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; if (file) attach(file); }} />
        {problem && <p role="alert" className="min-w-0 break-words text-xs text-destructive">{problem}</p>}
      </div>
    </div>
  );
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
