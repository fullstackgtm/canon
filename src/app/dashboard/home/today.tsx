"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowRight } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import type { CallList as Calls } from "../../../../convex/callList";
import type { FollowUp, FollowUps } from "../../../../convex/followUps";
import type { LostBuyers } from "../../../../convex/lostBuyers";
import type { Renewals } from "../../../../convex/renewals";
import { homeLists, homeOrder, personIn } from "../../../../convex/lib/homeOrder";
import { LoadingRows } from "@/components/dashboard";
import { nextWayLabel, WRITE_HASH } from "@/components/crm/write-to";
import { useReplies } from "@/components/crm/buyer-replies";
import { BuyersAtAccounts } from "@/components/crm/buyers-at-accounts";
import { useKeptCall } from "@/components/crm/call-form";
import { MissingHistory, MissingLeads, useMissingHistory } from "@/components/crm/crm-history";
import { useDealReview } from "@/components/crm/deal-review";
import { useDealStages } from "@/components/crm/deal-stages";
import { AskedEnquiry, EnquiryEmailSwitch, useEnquiries } from "@/components/crm/enquiries";
import { OthersWhoWrote, useFirstEmails } from "@/components/crm/first-emails";
import { useUnanswered } from "@/components/crm/unanswered";
import { useHeld, WaitingFailed } from "@/components/crm/waiting-rows";
import { buyerSearchHref, FIND_BUYERS_HREF, useBuyerSearch } from "@/components/icps/find-buyers";
import { useObjectLabels } from "@/components/records/object-labels";
import { recordHref } from "@/components/records/record-target";
import { useProjectedRead } from "@/components/records/use-projected-read";
import { useHandover } from "@/components/shell/use-handover";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { usePlannedDone, usePlannedOpen } from "@/components/modules/planned-tasks";
import { useTasksChanged } from "@/components/tasks/due-count";
import { useLocalDay } from "@/components/tasks/use-local-day";
import { useTaskSave } from "@/components/tasks/use-task-write";
import { WHO_CAN_SEARCH } from "@/lib/fill-prefill";
import { useOptionalQuery } from "@/lib/use-optional-query";
import type { ViewerClient } from "@/lib/viewer-session";
import { NextMeetings, useMeetings } from "./meetings";
import { TodayRow, type Item } from "./today-rows";
import { useYourAccounts } from "./your-accounts";

/** Shown before "Show more". What is due, and whoever replied, always shows. */
const FIRST_CALLS = 5;
/** Leads beside them, so a rep with a full pipeline still sees whom to win next. */
const FIRST_LEADS = 3;
const FIRST_SILENT = 3;
/** People not in Canon who wrote first. */
const FIRST_NEW = 5;
/** Follow-ups planned for many people at once come due on one day. */
const FIRST_PLANNED = 5;
/** A calendar just connected brings two weeks of meetings to ask about. */
const FIRST_ASKED = 4;

/** The pages the viewer has in their sidebar: what a hidden one lists is not listed here either. */
export type Pages = { deals?: string; people?: string; accounts?: string; tasks?: string };
export type SetupStep = { href: string; label: string; hint?: string };
/** What Today turned out to be: an empty workspace to start, a quiet day that offers the setup step, or anything else. */
export type TodayIs = "start" | "setup" | "other";

/**
 * Home's list of what to do today: every buyer once, in the order of convex/lib/homeOrder.ts, which an agent's
 * canon_home reads too. With nothing left it says so and offers one next step, and in an empty workspace the first one,
 * with the other `ways` to start; `onSettled` tells the page which, so it does not say it twice. It needs no AI plan.
 * `known` is undefined until the sidebar has loaded, and `setup` until it is known. Every list the viewer's role sees is
 * asked for at once, without waiting for the sidebar; what a page hidden there lists is then dropped and not read again.
 */
export function Today({ pages: known, setup, ways, onSettled }: { pages: Pages | undefined; setup: SetupStep | null | undefined; ways: readonly SetupStep[]; onSettled: (is: TodayIs) => void }) {
  const { mine } = useViewerSnapshot();
  const loaded = known !== undefined, pages = known ?? {};
  const today = useLocalDay();
  const labels = useObjectLabels();
  const handover = useHandover();
  const reads = (object: "deal" | "contact" | "task" | "account", field = "") => !!mine.objects[object]?.read && mine.objects[object].fields[field] !== "hidden";
  const sees = homeLists((page) => Boolean(pages[page === "my-work" ? "tasks" : page]), reads), asks = loaded ? sees : homeLists(() => true, reads);
  const { deals: seesDeals, calls: seesCalls } = sees;
  const kept = <R extends { value: unknown; failed: boolean }>(read: R, on: boolean): R => (on ? read : { ...read, value: null, failed: false });

  const linked = useSearchParams().get("enquiry");
  const enquiries = useEnquiries();
  const replies = useReplies();
  const firstEmails = useFirstEmails(), others = firstEmails.rows.filter((r) => !r.likely);
  const meetings = useMeetings();
  const unanswered = useUnanswered();
  const yours = useYourAccounts(asks.accounts), accounts = sees.accounts ? yours : { ...yours, list: null, failed: false };
  const review = kept(useDealReview({ on: asks.deals }), sees.deals);
  // The ones a module planned are its own, listed also where My work is hidden or the role has no tasks.
  const tasks = useProjectedRead<FollowUps>(useCallback((client: ViewerClient) => client.action(api.followUps.forHome, { today, planned: asks.tasks ? "too" : "only" }), [asks.tasks, today]));
  const calls = kept(useProjectedRead<Calls>(useCallback(async (client: ViewerClient) => (asks.calls ? client.action(api.callList.forHome, { today }) : null), [asks.calls, today])), sees.calls);
  const renewals = useProjectedRead<Renewals>(useMemo(() => settling((client, settle) => client.action(api.renewals.forHome, { today, settle })), [today]));
  const lost = kept(useProjectedRead<LostBuyers>(useMemo(() => settling(async (client, settle) => (asks.deals ? client.action(api.lostBuyers.forHome, { today, settle }) : null)), [asks.deals, today])), sees.deals);
  const { load: loadTasks } = tasks, { load: loadCalls } = calls, { load: loadRenewals } = renewals, { load: loadLost } = lost;
  useTasksChanged(loadTasks);
  const readTasks = useCallback(() => loadTasks(), [loadTasks]);
  const isOpen = usePlannedOpen(today, readTasks), finishPlanned = usePlannedDone(readTasks);
  useTasksChanged(loadRenewals);
  useTasksChanged(loadCalls);
  useTasksChanged(loadLost);

  // What a CRM brings in changes who comes first.
  const missing = useMissingHistory();
  const notIn = missing?.length;
  const hadMissing = useRef(notIn);
  useEffect(() => {
    if (hadMissing.current && notIn !== undefined && notIn < hadMissing.current) void loadCalls();
    hadMissing.current = notIn;
  }, [notIn, loadCalls]);

  // Whoever left another list since the calls were read was dealt with: their call goes too, and the calls are read again.
  const waiting = [...enquiries.rows, ...replies.rows, ...firstEmails.rows, ...unanswered.rows].flatMap((r) => r.contactId ?? []);
  const [seen, setSeen] = useState<{ calls: unknown; people: readonly string[] }>({ calls: undefined, people: [] });
  if (seen.calls !== calls.value) setSeen({ calls: calls.value, people: waiting });
  else if (waiting.some((id) => !seen.people.includes(id))) setSeen({ ...seen, people: [...new Set([...seen.people, ...waiting])] });
  const gone = seen.people.filter((id) => !waiting.includes(id));
  const whoLeft = gone.join();
  useEffect(() => { if (whoLeft) void loadCalls(); }, [whoLeft, loadCalls]);

  // A message told to Canon elsewhere, by the viewer or their agent, starts an account and moves a call back.
  const written = useOptionalQuery(api.unanswered.waiting, {})?.map((w) => `${w.id}:${w.showAt}`).join();
  const hadWritten = useRef(written);
  const { reload: loadAccounts } = yours;
  useEffect(() => {
    if (hadWritten.current !== undefined && written !== undefined && written !== hadWritten.current) { void loadAccounts(); void loadCalls(); }
    hadWritten.current = written;
  }, [written, loadAccounts, loadCalls]);

  // A follow-up ticked off here goes at once, and its buyer's call with it, until each list is read again.
  const save = useTaskSave((saves) => { if (!saves) void loadTasks(); });
  const [finished, setFinished] = useState<{ tasks: unknown; calls: unknown; ids: readonly string[] }>({ tasks: null, calls: null, ids: [] });
  const ticked = (task: FollowUp) => () => setFinished((was) => ({
    tasks: tasks.value, calls: calls.value, ids: [...(was.tasks === tasks.value || was.calls === calls.value ? was.ids : []), task.id, ...(task.person ? [task.person.id] : []), ...(task.deal ? [task.deal.id] : [])],
  }));
  const mayFinish = !mine.preview && mine.objects.task?.edit && !mine.objects.task.fields.status;
  const finish = (task: FollowUp) => (task.planned ? !mine.preview && task.planned.done ? () => finishPlanned(task, ticked(task)) : null
    : mayFinish ? () => save(task, { status: "completed" }, ticked(task)) : null);
  const dueTasks = tasks.value?.rows.filter((t) => (t.planned ? isOpen(t) : sees.tasks) && (finished.tasks !== tasks.value || !finished.ids.includes(t.id)));
  const dealt = new Set([...gone, ...(finished.calls === calls.value ? finished.ids : [])]);
  const toCall = calls.value?.rows.filter((r) => !dealt.has(r.id) && !(r.person && dealt.has(r.person.id)));

  // So does a customer whose next deal is open, or who has a later date.
  const [renewed, setRenewed] = useState<{ of: unknown; ids: readonly string[] }>({ of: null, ids: [] });
  const toRenew = renewals.value?.rows.filter((r) => renewed.of !== renewals.value || !renewed.ids.includes(r.id));

  const [answered, setAnswered] = useState<{ of: unknown; ids: readonly string[] }>({ of: null, ids: [] });
  const toTryAgain = lost.value?.rows.filter((r) => answered.of !== lost.value || !answered.ids.includes(r.id));

  // Rows come in from the top, so nothing moves down under the reader's finger.
  const settled = (read: { value: unknown; failed: boolean }) => read.value !== undefined || read.failed;
  const reached = !(enquiries.ready && replies.ready && firstEmails.ready && meetings.ready) ? 0 : !(loaded && settled(tasks) && settled(calls) && settled(renewals)) ? 1
    : !(unanswered.ready && (accounts.list !== undefined || accounts.failed) && settled(review)) ? 2 : 3;
  const [stage, setStage] = useState(reached);
  if (reached > stage) setStage(reached);

  const { items, deals: left } = homeOrder({
    ...(stage > 0 ? { enquiries: enquiries.rows, replies: replies.rows, firstEmails: firstEmails.rows.filter((r) => r.likely), meetings: meetings.lists } : {}),
    ...(stage > 1 ? { renewals: toRenew, tasks: dueTasks, calls: stage > 2 ? toCall : toCall?.filter((c) => c.reason === "due" || c.reason === "asked") } : {}),
    ...(stage > 2 ? { unanswered: unanswered.rows, accounts: accounts.list?.rows, deals: review.value?.rows, lost: toTryAgain } : {}),
  });

  // A call half written up on a row further down is in sight again on coming back.
  const [all, setAll] = useState(useKeptCall("call-list:", "unanswered:"));
  const held = useHeld<Item>((kept, row) => { const person = personIn(kept); return person !== undefined && person === personIn(row); });
  let silent = 0, fresh = 0, asked = 0, planned = 0, rest = 0, leads = 0;
  const first = items.filter((i) => all || (i.kind === "no_reply" ? ++silent <= FIRST_SILENT : i.kind === "first_email" ? ++fresh <= FIRST_NEW : i.kind === "meeting_over" ? ++asked <= FIRST_ASKED : i.kind === "task" && i.row.planned ? ++planned <= FIRST_PLANNED : i.kind !== "call" || i.row.reason === "due" || (i.row.lead ? ++leads <= FIRST_LEADS : ++rest <= FIRST_CALLS)));
  const shown = held.keep(first);
  const unsettled = left.filter((d) => !shown.some((i) => i.settle.some((s) => s.id === d.id)));
  const failures = [
    { what: "your website enquiries", failed: enquiries.failed, reload: enquiries.reload }, { what: "who replied", failed: replies.failed, reload: replies.reload }, { what: "who wrote to you first", failed: firstEmails.failed, reload: firstEmails.reload }, { what: "your meetings", failed: meetings.failed, reload: meetings.reload },
    { what: "your follow-ups", failed: tasks.failed, reload: () => loadTasks() }, { what: "who to call", failed: calls.failed, reload: () => loadCalls() }, { what: "who hasn’t answered", failed: unanswered.failed, reload: unanswered.reload },
    { what: "which lost buyers to try again", failed: lost.failed, reload: () => loadLost() },
    { what: "which customers to renew", failed: renewals.failed, reload: () => loadRenewals() }, { what: "your accounts", failed: accounts.failed, reload: accounts.reload }, { what: "which deals need a decision", failed: review.failed, reload: () => review.load() },
  ];
  // Lost buyers come last, so the rest never waits for them.
  const nothing = stage === 3 && settled(lost) && !shown.length && !unsettled.length && !others.length && !failures.some((f) => f.failed);
  const quiet = nothing && setup !== undefined;
  const list = calls.value;
  // Their companies all buy already, so what comes next is more like them.
  const customers = list?.startFrom === "customers" || Boolean(accounts.list?.customers);
  const offersSetup = quiet && !list?.writeTo && !customers && Boolean(setup);
  // Nobody and no company to go on from, nor anyone ranked and already dealt with. The call list can't say so to a role that sees no phone numbers or no accounts.
  const empty = offersSetup && Boolean(list) && !list?.startFrom && !list?.ranked && reads("contact", "phone") && !!mine.objects.account?.read;
  const is = stage < 3 || (!shown.length && !settled(lost)) || (nothing && !quiet) ? undefined : empty ? "start" : offersSetup ? "setup" : "other";
  useEffect(() => { if (is) onSettled(is); }, [is, onSettled]);

  const { labelOf: stageOf } = useDealStages(null);
  const day = { today, stageOf, seesPhones: reads("contact", "phone"), noHistory: Boolean(notIn), finish, say: meetings.say, asked: linked,
    renewed: (id: string) => { setRenewed((was) => ({ of: renewals.value, ids: [...(was.of === renewals.value ? was.ids : []), id] })); void loadRenewals(); },
    lostDone: (id: string) => { setAnswered((was) => ({ of: lost.value, ids: [...(was.of === lost.value ? was.ids : []), id] })); void loadLost(); },
    lostWith: (id: string) => toTryAgain?.find((r) => r.person?.id === id)?.id,
    lostBack: () => { void loadLost(); },
    reload: { enquiries: enquiries.reload, replies: replies.reload, accounts: accounts.reload } };
  const deals = labels("deal")!, plural = deals.pluralLabel.toLowerCase(), companies = labels("account")!.pluralLabel.toLowerCase();
  const has = (kind: Item["kind"]) => shown.some((i) => i.kind === kind);
  const [newLeads, otherCalls] = [true, false].map((lead) => shown.some((i) => i.kind === "call" && Boolean(i.row.lead) === lead));
  const notes = [
    shown.length > 1 && "Whoever wrote to you comes first, then today’s meetings and what is due, then customers whose next sale comes up, people who haven’t answered, the other calls, and last the buyers to try again. Each person is here once.",
    otherCalls && list?.of === "people" && seesDeals && (list.deals ? `No call to make now on the ${list.deals === 1 ? `open ${deals.label.toLowerCase()}` : `${list.deals} open ${plural}`} checked, so the calls are to people with a phone number.` : `No open ${plural}, so the calls are to people with a phone number.`),
    otherCalls && list?.of === "deals" && `Calls go by the largest amount for its stage.`,
    newLeads && "Leads nobody contacted yet come first among leads, the newest on top.",
    has("call") && list?.whose === "everyone" && "They are everyone’s you can see.",
    otherCalls && list?.partial && `Ranked from ${list.ranked} of them.`,
    renewals.value?.more && "More customers come up soon: they take the place of the ones you finish.",
    has("lost") && `Buyers you lost come back once they were left alone for a while${lost.value?.more ? ". More take the place of the ones you answer" : ""}.`,
    has("account") && `${labels("account")!.pluralLabel} to start are the best fit first. Contact someone there, or mark it working, to take it off.`,
  ].filter(Boolean).join(" ");
  const nobodyAt = shown.flatMap((i) => (i.kind === "account" && !i.row.person ? [i.row.id] : []));
  const moreTasks = (tasks.value?.more ?? 0) + (tasks.value?.old ?? 0);
  const moreAccounts = (accounts.list?.total ?? 0) - (accounts.list?.rows.length ?? 0);
  const link = "inline-flex items-center gap-1 text-xs text-muted-foreground hover:underline";

  return <>
    <section aria-label="Today" className="min-w-0">
      <h2 className="mb-2 text-sm font-medium">{empty ? "Start here" : "Today"}</h2>
      {handover && <p className="mb-2 border-l-2 border-primary pl-2 text-sm">{handover.from} <Link className="underline" href="/dashboard/accounts?owner=me" onClick={handover.read}>See them</Link></p>}
      {linked && <AskedEnquiry key={linked} id={linked} enquiries={enquiries} />}
      {failures.map(({ what, ...waiting }) => <WaitingFailed key={what} waiting={waiting} what={what} />)}
      {shown.length > 0 && <ol className="divide-y divide-border border border-border">
        {shown.map((item, i) => <TodayRow key={item.id} item={item} place={i + 1} day={day} onBusy={held.hold(item, i)} />)}
      </ol>}
      {(stage < 3 || (!shown.length && !settled(lost)) || (nothing && !quiet)) && <LoadingRows count={shown.length ? 1 : 3} />}
      {items.length > first.length && <button type="button" className="view-action mt-2" onClick={() => setAll(true)}>Show {items.length - first.length} more</button>}
      {stage > 0 && <OthersWhoWrote rows={others} />}
      {unsettled.length > 0 && <p className="mt-2 text-sm">
        {unsettled.length} {has("call") || items.some((i) => i.settle.length) ? "more " : ""}open {(unsettled.length === 1 ? deals.label : deals.pluralLabel).toLowerCase()} {unsettled.length === 1 ? "needs" : "need"} a decision. <Link className="underline" href="/dashboard/deals/review">Go through {unsettled.length === 1 ? "it" : "them"}</Link>
      </p>}
      {empty && setup && <Start setup={setup} ways={ways} />}
      {quiet && !empty && <Nothing list={list} customers={customers} setup={setup} pages={pages} companies={companies} />}
      {nobodyAt.length > 0 && <div className="mt-2"><BuyersAtAccounts ids={nobodyAt} /></div>}
      {notes && <p className="mt-2 text-xs text-muted-foreground">{notes}</p>}
      {missing && seesCalls && !quiet && <div className="mt-2"><MissingHistory missing={missing} /></div>}
      {seesCalls && <MissingLeads />}
      {!quiet && stage === 3 && <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
        {pages.tasks && <Link className={link} href={pages.tasks}>{moreTasks > 0 ? `${moreTasks} more follow-ups are due` : "All my tasks"} <ArrowRight className="size-3.5" /></Link>}
        {seesDeals && <Link className={link} href={pages.deals!}>All {plural} <ArrowRight className="size-3.5" /></Link>}
        {pages.accounts && accounts.list && (accounts.list.total > 0 || Boolean(accounts.list.customers)) && <Link className={link} href="/dashboard/accounts?owner=me">{moreAccounts > 0 ? `${moreAccounts.toLocaleString()} more ${companies} to start` : `All your ${companies}`} <ArrowRight className="size-3.5" /></Link>}
      </div>}
      {quiet && pages.tasks && moreTasks > 0 && <Link className={`mt-2 ${link}`} href={pages.tasks}>{moreTasks} older {moreTasks === 1 ? "follow-up is" : "follow-ups are"} still open <ArrowRight className="size-3.5" /></Link>}
      {linked && <EnquiryEmailSwitch />}
    </section>
    <NextMeetings meetings={stage > 0 ? meetings.lists.later : []} untold={stage > 0 ? meetings.untold : []} say={meetings.say} />
  </>;
}

/** A read that, asked again, waits for the save that asked for it. */
function settling<T>(read: (client: ViewerClient, settle: boolean) => Promise<T>) {
  let again = false;
  return (client: ViewerClient) => { const settle = again; again = true; return read(client, settle); };
}

/** A workspace with nobody in it yet: the first thing to do, and the other ways to begin. */
function Start({ setup, ways }: { setup: SetupStep; ways: readonly SetupStep[] }) {
  return (
    <div className="border border-border p-4 text-sm">
      {setup.hint && <p className="mb-3 max-w-[60ch]">{setup.hint}</p>}
      <Link className="view-action view-action-primary" href={setup.href}>{setup.label}</Link>
      {ways.length > 0 && <>
        <p className="mt-5 text-muted-foreground">Or begin another way</p>
        <ul className="mt-1 divide-y divide-border">
          {ways.map((way) => <li key={way.href}><Link className="flex items-center justify-between gap-3 py-3 hover:underline" href={way.href}>{way.label}<ArrowRight className="size-3.5 shrink-0" /></Link></li>)}
        </ul>
      </>}
      <p className="mt-3 text-muted-foreground">Once there is someone to contact, this page says who comes first each day.</p>
    </div>
  );
}

/** Nothing left for today: say so, with one thing to go on with. */
function Nothing({ list, customers, setup, pages, companies }: { list: Calls | null | undefined; customers: boolean; setup: SetupStep | null | undefined; pages: Pages; companies: string }) {
  const search = useBuyerSearch();
  const icp = useOptionalQuery(api.addRecords.context)?.icps.find((i) => i.active);
  const buyers = list?.startFrom === "companies" && (search.mayRun || (!search.on && search.mayAdd));
  const ask = list?.writeTo && (list.writeTo.by === "office" || list.writeTo.by === "lookup" || list.writeTo.by === "look") ? { ...list.writeTo, by: list.writeTo.by } : null;
  const step = ask ? {
    words: `Start with ${ask.name}, whom nobody here has been in touch with yet. There is no address for them${ask.by === "office" ? `, but you can call ${ask.company ?? "their company"} and ask for them` : ". Canon can look for one"}.`,
    href: recordHref("contact", ask.id) + WRITE_HASH[ask.by], label: nextWayLabel(ask.by, ask.name, ask.company),
  } : list?.writeTo ? {
    words: `Start with ${list.writeTo.name}, whom nobody here has written to yet${list.writeTo.by === "linkedin" ? ". Their LinkedIn profile is on record: write to them there yourself, and Canon follows up with you" : list.writeTo.by === "text" ? ". Their number is on record: text them from your own phone, and Canon follows up with you" : ""}.`,
    href: recordHref("contact", list.writeTo.id) + WRITE_HASH[list.writeTo.by], label: `${list.writeTo.by === "text" ? "Text" : "Write to"} ${list.writeTo.name}${list.writeTo.by === "linkedin" ? " on LinkedIn" : ""}`,
  } : customers ? {
    words: `Your ${companies} are customers already. ${icp ? "Look for more like the ones who buy from you." : "Say which are like the ones who buy from you, to look for more of them."} Give one a renewal date on its page, and it comes back here a month before.`,
    href: icp && search.mayRun ? buyerSearchHref(icp.key) : "/dashboard/icps", label: "Find more like them",
  } : setup ? { words: setup.hint, href: setup.href, label: setup.label }
    : buyers ? {
      words: `You have ${companies} to win, but nobody to call there yet. ${search.mayRun ? "Pick the ones you most want to reach, and Canon looks for the people to contact there." : "Add the people you know there, with their phone numbers or emails."}`,
      href: FIND_BUYERS_HREF, label: search.mayRun ? "Find their buyers" : "Add their people",
    }
    : list?.startFrom === "companies" ? { words: WHO_CAN_SEARCH, href: pages.accounts, label: `Open ${companies}` }
    : list?.startFrom === "people" && pages.people ? { words: "There is nobody to call with a phone number yet. Add their numbers or emails to see who to contact.", href: pages.people, label: "Open people" }
    : pages.accounts ? { words: "A good time to find someone new to sell to.", href: pages.accounts, label: "Find customers" }
    : { words: undefined, href: pages.deals ?? pages.people, label: "Look through what is open" };
  return (
    <div className="flex flex-wrap items-center gap-3 border border-border p-4 text-sm">
      <div className="min-w-0 flex-1 basis-64">
        <p className="font-medium">Nothing waits for you today</p>
        {step.words && <p className="mt-1 text-muted-foreground">{step.words}</p>}
      </div>
      {step.href && <Link className="view-action view-action-primary" href={step.href}>{step.label}</Link>}
    </div>
  );
}
