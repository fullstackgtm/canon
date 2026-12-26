"use client";

/** What a buyer wrote, for the mailbox's owner to read where they answer it, and who else their answer goes to (convex/theirEmail.ts). */
import { useEffect, useState, type ReactNode } from "react";
import { Loader2, Mail } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { HomeReply } from "../../../convex/buyerReplies";
import { CC_MAX } from "../../../convex/lib/email/deal";
import type { InCopy, LeftOut } from "../../../convex/lib/email/theirEmail";
import type { ReadEmail } from "../../../convex/theirEmail";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useViewerSession } from "@/components/shell/viewer-session";
import { CopyList, Words } from "./email-parts";

type NoticeId = Id<"notifications">;
const FAILED: ReadEmail = { email: null, problem: "Canon couldn’t open this email right now.", answer: null };
const link = "text-xs text-muted-foreground underline hover:text-foreground";
const firstName = (name: string) => name.split(" ")[0];

const textShown = (email: NonNullable<ReadEmail["email"]>, whole: boolean) => (whole && email.whole) || email.text;

/** One email, fetched when it is asked for and held nowhere but here; null until it is in. */
function useRead(id: NoticeId | undefined): [ReadEmail | null, () => void] {
  const session = useViewerSession();
  const [got, setGot] = useState<{ id: NoticeId; read: ReadEmail } | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!id) return;
    let latest = true;
    const keep = (read: ReadEmail) => { if (latest) setGot({ id, read }); return undefined; };
    void session.run((client) => client.action(api.theirEmail.read, { id }), keep, () => { keep(FAILED); });
    return () => { latest = false; };
  }, [session, id, round]);
  return [id && got?.id === id ? got.read : null, () => { setGot(null); setRound((n) => n + 1); }];
}

function Letter({ read, again, whole, setWhole }: { read: ReadEmail | null; again: () => void; whole: boolean; setWhole: (whole: boolean) => void }) {
  if (!read) return <p role="status" className="flex items-center gap-1.5 text-sm text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Opening their email…</p>;
  const { email, problem } = read;
  if (!email) return <p role="status" className="break-words text-sm text-muted-foreground" data-testid="their-email-problem">{problem} <button type="button" className="underline hover:text-foreground" onClick={again}>Try again</button></p>;
  const files = [...email.files, ...(email.moreFiles ? [`${email.moreFiles} more`] : [])];
  return (
    <div className="space-y-1 text-sm" data-testid="their-email">
      <Words said={{ words: [{
        label: `${email.from.name ? `${email.from.name}, ` : ""}${email.from.email} · ${new Date(email.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`,
        value: textShown(email, whole) || "There is no text in this email.",
      }] }} />
      {files.length > 0 && <p className="break-words text-xs text-muted-foreground">Files, to open in your mailbox: {files.join(", ")}</p>}
      {email.pictures > 0 && <p className="text-xs text-muted-foreground">{email.pictures === 1 ? "A picture" : `${email.pictures} pictures`} in the text can’t be shown here.</p>}
      {problem && <p className="text-xs text-muted-foreground">This is the text Canon kept. {problem}</p>}
      {email.whole && <button type="button" className={link} onClick={() => setWhole(!whole)}>{whole ? "Show only what they wrote on top" : "Show the whole email"}</button>}
    </div>
  );
}

function One({ id }: { id: NoticeId }) {
  const [read, again] = useRead(id);
  const [whole, setWhole] = useState(false);
  return <Letter read={read} again={again} whole={whole} setWhole={setWhole} />;
}

/** The other emails that wait from the same buyer, one more at a time. */
function Others({ ids }: { ids: readonly NoticeId[] }) {
  const [open, setOpen] = useState(0);
  return <>
    {ids.slice(0, open).map((id) => <One key={id} id={id} />)}
    {ids.length > open && <button type="button" className={link} onClick={() => setOpen(open + 1)}>Show another email that waits ({ids.length - open})</button>}
  </>;
}

/** On a reply's row: what they wrote, a press away. */
export function ReadIt({ ids, name }: { ids: readonly NoticeId[]; name: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <button type="button" className="view-action" aria-expanded={open} aria-label={open ? `Hide what ${name} wrote` : `Read what ${name} wrote`} onClick={() => setOpen(!open)}><Mail className="size-3" /> {open ? "Hide it" : "Read it"}</button>
      {open && <><One key={ids[0]} id={ids[0]} /><Others ids={ids.slice(1)} /></>}
    </div>
  );
}

const WHY: Record<LeftOut["why"], string> = {
  team: "on your side", automated: "an automated address", barred: "may not be written to", full: `past the ${CC_MAX} one email copies`, address: "an address Canon can’t write to",
};
const called = ({ name, address }: InCopy) => (name === address ? address : `${name} (${address})`);

/**
 * The reply the message box answers: its text beside the box (`email`), the draft's words (`shown`), and who the answer
 * goes to besides them (`cc`, with `copy` to see and change it). `held` says why it can't go yet.
 */
export function useTheirEmail(reply: HomeReply | undefined, name: string): { email: ReactNode; copy: ReactNode; cc: string[]; opening: boolean; held: string | null; shown: { text: string; language: string | null } | null } {
  const { mine } = useViewerSnapshot();
  const id = mine.preview ? undefined : reply?.ids[0];
  const [read, again] = useRead(id);
  const [wholeOf, setWholeOf] = useState<NoticeId | null>(null);
  /** Who the person took out of this answer, or everyone, which needs no waiting for who there was. */
  const [chosen, setOut] = useState<{ id: NoticeId; out: readonly string[] | "all" } | null>(null);
  if (!reply || !id) return { email: null, copy: null, cc: [], opening: false, held: null, shown: null };

  const out = chosen?.id === id ? chosen.out : [];
  // Without the email, whom Canon saw in copy when it came in.
  const seen = reply.colleagues.flatMap((c) => (c.how !== "named" && c.address ? [{ address: c.address, name: c.name, barred: c.barred }] : []));
  const open = seen.filter((c) => !c.barred);
  const { cc: on, left, more }: NonNullable<ReadEmail["answer"]> = !read ? { cc: [], left: [], more: 0 } : read.answer
    ?? { cc: open.slice(0, CC_MAX), left: [...seen.filter((c) => c.barred).map((c) => ({ ...c, why: "barred" as const })), ...open.slice(CC_MAX).map((c) => ({ ...c, why: "full" as const }))], more: 0 };
  // Their own other address stays in an answer to them alone: it may be the one they wrote from.
  const cc = on.filter((p) => (out === "all" ? p.own : !out.includes(p.address))).map((p) => p.address);
  const others = cc.some((a) => !on.find((p) => p.address === a)?.own);
  const unseen = read !== null && !read.answer;
  const whole = wholeOf === id;
  const waits = !read && out !== "all";
  const first = firstName(name);
  return {
    email: <div className="space-y-2 py-1"><Letter read={read} again={again} whole={whole} setWhole={(on) => setWholeOf(on ? id : null)} /><Others key={id} ids={reply.ids.slice(1)} /></div>,
    copy: !waits && !unseen && !on.length && !left.length ? null : <>
      <span className="self-start pt-0.5 text-muted-foreground">Cc</span>
      <div className="min-w-0 space-y-1" data-testid="their-email-copy">
        <CopyList cc={cc} nameOf={(address) => on.find((p) => p.address === address)?.name} onOut={(address) => setOut({ id, out: [...(out === "all" ? on.filter((p) => !p.own).map((p) => p.address) : out), address] })} />
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {waits ? <span>Finding out who else was on their email…</span> : !others && <span>Only {first} gets this.</span>}
          {(waits || others) && <button type="button" className={link} onClick={() => setOut({ id, out: "all" })}>Answer only {first}</button>}
          {!waits && cc.length < on.length && <button type="button" className={link} onClick={() => setOut(null)}>Put everyone back</button>}
        </p>
        {unseen && <p className="text-xs text-muted-foreground">Canon can’t see who was on this email, so there may have been others.</p>}
        {left.length > 0 && <p className="break-words text-xs text-muted-foreground">Left out: {left.map((p) => `${called(p)}, ${WHY[p.why]}`).join("; ")}{more > 0 && `; and ${more} more`}.</p>}
      </div>
    </>,
    cc, opening: !read,
    held: waits ? "Canon is finding out who else was on their email." : null,
    shown: read?.email?.text.trim() ? { text: textShown(read.email, whole), language: read.email.language } : null,
  };
}
