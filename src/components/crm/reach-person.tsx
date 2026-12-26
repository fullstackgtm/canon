"use client";

/**
 * How to reach a person who has no email address that works (convex/reach.ts): the best way first, the address they may
 * have, said to be a guess, and one press that looks for ways on the web on the presser's ChatGPT plan.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Loader2, Search } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Look, Reach } from "../../../convex/reach";
import { LOOK_MAX } from "../../../convex/lib/addRecords";
import type { WayKind } from "../../../convex/lib/research/reachPerson";
import { ChatgptConnect } from "@/app/dashboard/integrations/chatgpt-card";
import { useCapability } from "@/components/integration-gate";
import { PhoneLink } from "@/components/records/fields";
import { RecordLink } from "@/components/records/record-context";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSession } from "@/components/shell/viewer-session";
import { plural } from "@/lib/plural";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { useContactRulesChanged } from "./use-may-write";

/** What can be done to reach them, null until known, read again when the record or a look changes. */
export type Reaching = { reach: Reach | null; look: Look | null; failed: boolean; read: () => void };
export function useReach(contactId: string, about: string | number = 0, on = true): Reaching {
  const session = useViewerSession();
  const [answer, setAnswer] = useState<{ contactId: string; reach: Reach | null } | null>(null);
  const live = useOptionalQuery(api.reach.looks, on ? { contactIds: [contactId] } : "skip")?.[0] ?? null;
  const turn = useRef(0);
  const read = useCallback(() => {
    const mine = ++turn.current;
    if (on) void session.run((client) => client.action(api.reach.forPerson, { contactId }),
      (reach) => { if (mine === turn.current) setAnswer({ contactId, reach }); }, () => { if (mine === turn.current) setAnswer((had) => (had?.contactId === contactId && had.reach ? had : { contactId, reach: null })); });
  }, [session, contactId, on]);
  const ended = live?.state === "done" ? live.at : 0;
  const reach = answer?.contactId === contactId ? answer.reach : null;
  const connected = useOptionalQuery(api.chatgptAuth.status, reach?.look === "connect" ? {} : "skip")?.status === "connected";
  useEffect(read, [read, about, ended, connected]);
  useContactRulesChanged(contactId, read);
  return { reach, look: live ?? reach?.last ?? null, failed: answer?.contactId === contactId && answer.reach === null, read };
}

const WAY: Record<WayKind, string> = { email: "a work address", linkedin: "a LinkedIn profile", phone: "a number of their own", office: "their company’s main number" };
const FOUND: Record<WayKind, string> = { email: "Address", linkedin: "LinkedIn profile", phone: "Their number", office: "Company’s number" };
const either = (words: string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words.at(-1)}`);
const STOPPED: Record<string, string> = {
  plan_limit: "Your ChatGPT plan reached its limit, so Canon stopped. Try again when the limit resets.",
  plan_signed_out: "ChatGPT signed you out, so Canon stopped. Connect your plan again.",
  web_slow: "The pages took too long, so Canon stopped.",
  web_search: "A search failed before the end.",
  stopped: "It broke off before the end.",
  changed: "Their name or company changed while Canon was looking, so nothing was kept. Look again.",
  no_access: "Your access to this person changed, so Canon stopped.",
};
const hostOf = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; } };

/** What a look came to: each thing with the page it stands on, and what was tried and not found. A number is called from the lines above it, which know whether it may be. */
function LookResult({ look }: { look: Look }) {
  return (
    <div className="space-y-1 border-l-2 border-border pl-3" data-testid="look-result">
      {look.found.map((way) => (
        <p key={way.kind} className="break-words">{FOUND[way.kind]}: {way.kind === "phone" || way.kind === "office" ? <span className="tabular-nums">{way.value}</span>
          : way.kind === "linkedin" ? <a className="underline underline-offset-2" href={way.value} target="_blank" rel="noopener noreferrer">{way.value.replace(/^https:\/\/www\./, "")}</a> : way.value}
          {/^https?:/i.test(way.url) && <span className="text-muted-foreground">, from <a className="underline underline-offset-2" href={way.url} target="_blank" rel="noopener noreferrer">{hostOf(way.url)}</a></span>}
          {way.unsaved && <span className="block text-xs text-muted-foreground">Not saved: {way.unsaved}</span>}
        </p>
      ))}
      {look.error && <p>{STOPPED[look.error] ?? STOPPED.stopped}</p>}
      {look.error !== "no_access" && look.error !== "changed" && <p className="text-xs text-muted-foreground">
        {look.missed.length > 0 && `No page showed ${either(look.missed.map((kind) => WAY[kind]))}. `}Canon read {plural(look.pages, "page", "pages")} and ran {plural(look.searches, "search", "searches")}{look.state === "done" && ` on ${new Date(look.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`}.
      </p>}
    </div>
  );
}

/** Over the box to write in, once a look gave them this address: what else it found, and where. */
export function FoundAddress({ look, email }: { look: Look | null; email: string | null }) {
  return email && look?.state === "done" && look.found.some((way) => way.value === email) ? <div className="mb-3 text-sm"><LookResult look={look} /></div> : null;
}

/** Look for ways to reach these people on the viewer's plan. */
export function useLook(onStarted?: (ids: string[]) => void) {
  const { busy, run, session } = useViewerTask();
  const start = (contactIds: string[]) => void run((client) => client.action(api.reach.look, { contactIds }), ({ started, skipped, problem }) => {
    if (problem) void viewerToast(session).error(problem);
    if (skipped.length) void viewerToast(session).error(contactIds.length === 1 ? skipped[0]!.why : `${plural(skipped.length, "person", "people")} left out. ${skipped[0]!.why}`);
    if (started.length) onStarted?.(started);
  }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
  return { busy, start };
}

/** The guess and the look, for whatever box says that there is no address that works. */
export function LookForWays({ contactId, name, reach, look, onFound }: { contactId: string; name: string; reach: Reach; look: Look | null; onFound: () => unknown }) {
  const { busy, start } = useLook();
  const { busy: taking, run, session } = useViewerTask();
  const [connecting, setConnecting] = useState(false);
  const going = look !== null && look.state !== "done";
  const saved = look?.state === "done" && look.found.some((way) => !way.unsaved) ? look.at : 0;
  // What a look saved while this page is open: the page shows it. One that was over before is on the record already.
  const watched = useRef(false);
  useEffect(() => {
    if (going) watched.current = true;
    else if (saved && watched.current) { watched.current = false; onFound(); }
  }, [going, saved, onFound]);
  const { guess } = reach;
  if (reach.alone) return null;
  return <>
    {guess && !going && (
      <div className="space-y-2" data-testid="guess">
        <p className="break-words"><span className="font-medium">{guess.address}</span> is a guess: {guess.why}{guess.url && <> (<a className="underline underline-offset-2" href={guess.url} target="_blank" rel="noopener noreferrer">{hostOf(guess.url)}</a>)</>}. Nobody has checked it, so Canon never sends to it by itself.</p>
        <button type="button" className="view-action" disabled={taking} data-testid="take-guess"
          onClick={() => void run(async (client) => { const out = await client.action(api.reach.takeGuess, { contactId, address: guess.address }); await client.step(async () => onFound()); return out; },
            ({ address }) => { void viewerToast(session).success(`Saved ${address} as a guess. If an email to it comes back, Canon says so here.`); }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); })}>
          {taking && <Loader2 className="size-3.5 animate-spin" />}Use this address
        </button>
      </div>
    )}
    {going ? (
      <p role="status" className="flex items-start gap-2" data-testid="looking"><Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin" />
        <span>{look.state === "waiting" ? `Next in line: Canon looks for ways to reach ${name} after the people before them.` : `Looking for ways to reach ${name}: their company’s own pages first, then a web search. This can take three minutes, and goes on if you leave.`}</span></p>
    ) : reach.look === "ready" ? (
      <div className="space-y-1">
        <button type="button" className="view-action" disabled={busy} onClick={() => start([contactId])} data-testid="look-for-ways">{busy ? <Loader2 className="size-3.5 animate-spin" /> : <Search className="size-3.5" />}{look ? "Look again" : `Look for a way to reach ${name}`}</button>
        <p className="text-xs text-muted-foreground">Reads their company’s website and searches the web, on your ChatGPT plan. Only what a page shows is kept.</p>
      </div>
    ) : reach.look === "connect" && (
      <div className="space-y-2">
        <p>Canon can look for {name}’s address, LinkedIn profile and number on the web, on your own ChatGPT plan.</p>
        {connecting ? <ChatgptConnect /> : <button type="button" className="view-action" onClick={() => setConnecting(true)} data-testid="look-connect">Connect your ChatGPT plan</button>}
      </div>
    )}
    {look?.state === "done" && <LookResult look={look} />}
  </>;
}

/** The numbers to call, the person's first, for someone who can't be written to. */
export function CallWays({ name, reach }: { name: string; reach: Reach }) {
  if (!reach.phone && !reach.office) return null;
  return <div className="space-y-1" data-testid="call-ways">
    {reach.phone && <p>Call {name} on <PhoneLink number={reach.phone} className="font-medium tabular-nums" />.</p>}
    {reach.office && <p>{reach.phone ? "Or call" : "Call"} {reach.office.company} on <PhoneLink number={reach.office.number} className="font-medium tabular-nums" /> and ask for {name}.</p>}
  </div>;
}

type Listed = { id: string; fullName: string; email?: string | null; linkedinUrl?: string | null; phone?: string | null };
/** Looking for several people of a list at once, where no email lookup is set up: null where there is nobody to look for, or nothing to look with. */
export function useLookForMany(onDone: () => void): { button: (people: readonly Listed[], className: string) => ReactNode; panel: ReactNode } {
  const findsEmails = useCapability("email.find");
  const plan = useOptionalQuery(api.reach.mayLook, findsEmails === false ? {} : "skip");
  const [people, setPeople] = useState<Array<{ id: string; name: string }>>([]);
  const [going, setGoing] = useState<string[] | null>(null);
  const [connecting, setConnecting] = useState(false);
  const { busy, start } = useLook(setGoing);
  const connected = plan?.connected === true;
  return {
    button: (rows, className) => {
      // Those nothing is known of come first.
      const missing = rows.filter((row) => !row.email).sort((a, b) => Number(Boolean(a.linkedinUrl || a.phone)) - Number(Boolean(b.linkedinUrl || b.phone)));
      if (findsEmails !== false || !plan || !missing.length) return null;
      const first = missing.slice(0, LOOK_MAX);
      return <button type="button" className={className} disabled={busy} data-testid="look-for-many" onClick={() => {
        if (!connected) { setConnecting(true); return; }
        setPeople(first.map((row) => ({ id: row.id, name: row.fullName })));
        start(first.map((row) => row.id));
      }}>Find ways to reach {missing.length > LOOK_MAX ? `the first ${LOOK_MAX}` : plural(first.length, "person", "people")}</button>;
    },
    panel: going ? <LookProgress people={people.filter((person) => going.includes(person.id))} onDone={onDone} onClose={() => setGoing(null)} />
      : connecting && !connected ? <div className="mb-4 space-y-2 text-sm"><p>Canon looks for addresses, LinkedIn profiles and numbers on the web, on your own ChatGPT plan. Connect it, then press again.</p><ChatgptConnect /></div> : null,
  };
}

/** How a press on several people goes, and who can be reached now. */
function LookProgress({ people, onDone, onClose }: { people: ReadonlyArray<{ id: string; name: string }>; /** One more person's look ended. */ onDone: () => void; onClose: () => void }) {
  const looks = useOptionalQuery(api.reach.looks, { contactIds: people.map((p) => p.id) });
  const done = looks?.filter((look) => look.state === "done") ?? [];
  const before = useRef(0);
  useEffect(() => { if (done.length > before.current) onDone(); before.current = done.length; }, [done.length, onDone]);
  const over = done.length >= people.length;
  return (
    <section aria-label="Ways to reach people" className="mb-4 space-y-2 border border-border bg-card px-4 py-3 text-sm" data-testid="look-progress">
      <p role="status" className="flex items-center gap-2 font-medium">{!over && <Loader2 className="size-3.5 animate-spin" />}{over ? `Looked for ways to reach ${plural(people.length, "person", "people")}.` : `Looking for ways to reach ${plural(people.length, "person", "people")} on your ChatGPT plan, one at a time: ${done.length} done.`}</p>
      <ul className="space-y-2">
        {people.flatMap(({ id, name }) => { const look = done.find((one) => one.contactId === id); return look ? [<li key={id} className="space-y-1"><RecordLink object="contact" id={id} recordName={name} className="font-medium underline underline-offset-2">{name}</RecordLink><LookResult look={look} /></li>] : []; })}
      </ul>
      {over && <button type="button" className="view-action" onClick={onClose}>Close</button>}
    </section>
  );
}
