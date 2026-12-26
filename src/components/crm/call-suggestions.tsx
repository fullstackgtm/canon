"use client";

import { IntegrationGate } from "@/components/integration-gate";

import { useMemo, useState } from "react";
import { useQuery } from "convex/react";
import { ChevronDown, ChevronUp, Loader2, Plus, X } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import Link from "next/link";
import { conversationHref } from "./conversations";
import { ProposalEvidence } from "./deal-gaps";
import { recordHref } from "@/components/records/record-target";
import { useViewerSession } from "@/components/shell/viewer-session";
import { announceDealStage } from "@/components/records/record-context";
import { typedMoney } from "../../../convex/lib/objects/cellFormats";
import { viewerToast } from "@/lib/viewer-toast";
import { cn, formatCurrency, getErrorMessage } from "@/lib/utils";
import { SafeExternalLink } from "@/components/ui/safe-external-link";
import { safeHttpUrl } from "@/lib/safeUrl";

type Group = NonNullable<ReturnType<typeof useQuery<typeof api.callSuggestions.mine>>>["groups"][number];

type Kind = Group["suggestions"][number]["kind"];

const KINDS: Array<{ value: Kind; label: string; one: string; many: string }> = [
  { value: "contact", label: "People", one: "person", many: "people" },
  { value: "account", label: "Companies", one: "company", many: "companies" },
  { value: "deal", label: "Deals", one: "deal", many: "deals" },
  { value: "stage", label: "Stage changes", one: "stage change", many: "stage changes" },
  { value: "update", label: "Changes", one: "change", many: "changes" },
];

type Source = "email" | "linkedin" | "call" | "calendar" | "deal";
const SOURCES: Array<{ value: Source; label: string }> = [
  { value: "email", label: "Email" },
  { value: "linkedin", label: "LinkedIn" },
  { value: "call", label: "Call" },
  { value: "calendar", label: "Calendar" },
  { value: "deal", label: "Missing on deals" },
];
const sourceOf = (g: Group): Source | null => g.source;

/** Suggestions the list renders at a time; "Show more" adds this many. */
const PAGE = 40;
/** Suggestions one create takes (convex/callSuggestions.ts CREATE_MAX) and one dismiss takes (DISMISS_MAX). */
const CREATE_CHUNK = 25;
const DISMISS_CHUNK = 250;

/** What an accept did: records added, fields changed, and the next step among them. */
export type Accepted = { companies: number; people: number; deals: number; updated: number; nextStep: string | null };

/** The one field a change is of (lib/calls/suggestions.ts planUpdates), as a person reads it. */
function changeOf({ values }: Group["suggestions"][number]): { field: string; value: string } {
  if (values.nextStep) return { field: "Next step", value: values.nextStep };
  if (values.closeDate) return { field: "Close date", value: new Date(`${values.closeDate}T12:00:00`).toLocaleDateString(undefined, { dateStyle: "medium" }) };
  return { field: "Job title", value: values.title ?? "" };
}

/** When a listed person and the team last spoke, and whose turn that leaves. */
const lastSpoke = ({ at, by }: NonNullable<Group["suggestions"][number]["spoke"]>) =>
  `Last spoke ${new Date(at).toLocaleDateString(undefined, { dateStyle: "medium" })}. ${{ them: "They wrote last", you: "You wrote last", team: "Your team wrote last" }[by]}.`;

type DealEdit = { name: string; amount: string; close: string };
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * One conversation's ticked ids in creates of at most CREATE_CHUNK, a company with its people in the same create: a
 * website the reviewer corrected only reaches the people created alongside it. Deals go last, after their people.
 */
function packed(g: Group, ids: string[]): string[][] {
  const kindOf = new Map<string, Group["suggestions"][number]>(g.suggestions.map((s) => [s.id, s]));
  const buckets = new Map<string, string[]>();
  for (const id of ids) {
    const s = kindOf.get(id)!;
    const key = s.kind === "deal" ? "~deal" : s.values.domain ?? `~${id}`;
    buckets.set(key, [...(buckets.get(key) ?? []), id]);
  }
  const order = { update: 0, account: 1, contact: 2, deal: 3, stage: 4 } as const;
  const out: string[][] = [];
  for (const [, bucket] of [...buckets].sort(([a], [b]) => Number(a === "~deal") - Number(b === "~deal"))) {
    bucket.sort((a, b) => order[kindOf.get(a)!.kind] - order[kindOf.get(b)!.kind]);
    const last = out[out.length - 1];
    if (last && last.length + bucket.length <= CREATE_CHUNK) last.push(...bucket);
    else out.push(...chunks(bucket, CREATE_CHUNK));
  }
  return out;
}

const chunks = <T,>(items: T[], size: number) => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

/**
 * What your meetings, email threads and LinkedIn conversations suggest adding (convex/callSuggestions.ts). One
 * summary bar that opens the list; nothing when there are none. Filter by source and kind, tick rows (or every row
 * the filter shows) and accept or dismiss them together. A page opens on its own kind: people on People, and so on.
 */
export function CallSuggestions({ kind: initialKind, className, defaultOpen = false, callId, onAccepted }: {
  kind?: Kind; className?: string;
  /** Only what this call says, all of it ticked: the person just brought it in and is looking at nothing else. */
  callId?: string;
  /** The page is about these: the list starts open. */
  defaultOpen?: boolean;
  /** What an accept added, for the page to say what comes next. */
  onAccepted?: (added: Accepted) => void;
}) {
  const data = useQuery(api.callSuggestions.mine);
  const session = useViewerSession();
  const toast = viewerToast(session);
  const [open, setOpen] = useState(defaultOpen);
  const [kind, setKind] = useState<Kind | "all">(initialKind ?? "all");
  const [source, setSource] = useState<Source | "all">("all");
  const [shown, setShown] = useState(PAGE);
  const [chosen, setPicked] = useState<Set<string> | null>(null);
  const [websites, setWebsites] = useState<Record<string, string>>({});
  const [deals, setDeals] = useState<Record<string, DealEdit>>({});
  const [busy, setBusy] = useState<string | null>(null);

  const all = useMemo(() => (data?.groups ?? []).filter((g) => !callId || g.callId === callId), [data, callId]);
  const picked = useMemo(() => chosen ?? new Set<string>(callId ? all.flatMap((g) => g.suggestions.map((s) => s.id)) : []), [chosen, callId, all]);
  const canCreateDeals = data?.canCreateDeals ?? false;
  const groups = useMemo(() => all.flatMap((g) => {
    if (source !== "all" && sourceOf(g) !== source) return [];
    if (kind === "all") return [g];
    if (!g.suggestions.some((s) => s.kind === kind)) return [];
    if (kind !== "contact") return [{ ...g, suggestions: g.suggestions.filter((s) => s.kind === kind) }];
    // People at a company only named in the meeting keep that company beside them: it is confirmed (or its website
    // corrected) before they are added under it.
    const domains = new Set(g.suggestions.filter((s) => s.kind === "contact").map((s) => s.values.domain));
    return [{ ...g, suggestions: g.suggestions.filter((s) => s.kind === "contact" || (s.kind === "account" && s.evidence && domains.has(s.values.domain))) }];
  }), [all, kind, source]);
  // Anything can be ticked to dismiss; accepting skips deals for those who may not create them.
  const visibleIds = useMemo(() => groups.flatMap((g) => g.suggestions.map((s) => s.id)), [groups]);
  // What is ticked and on screen: a ticked row the filter or "Show more" hides is not acted on.
  const onScreen = visibleIds.slice(0, shown);
  const live = new Set<string>(onScreen);
  const selected = [...picked].filter((id) => live.has(id));
  if (!data || !all.length) return null;

  const total = all.reduce((n, g) => n + g.suggestions.length, 0);
  const count = (k: Kind) => all.reduce((n, g) => n + g.suggestions.filter((s) => s.kind === k).length, 0);
  const bySource = (src: Source) => all.filter((g) => sourceOf(g) === src).reduce((n, g) => n + g.suggestions.length, 0);
  // Render up to `shown` suggestions; a long conversation is cut and continues on "Show more".
  const page: { group: Group; displayed: Group["suggestions"] }[] = [];
  let budget = shown;
  for (const g of groups) {
    if (budget <= 0) break;
    page.push({ group: g, displayed: g.suggestions.slice(0, budget) });
    budget -= g.suggestions.length;
  }
  const rows = groups.reduce((n, g) => n + g.suggestions.length, 0);
  const allPicked = onScreen.length > 0 && selected.length === onScreen.length;

  const pick = (change: (held: Set<string>) => Set<string>) => setPicked((held) => change(held ?? picked));
  const toggle = (id: string) => pick((p) => {
    const next = new Set(p);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const toggleGroup = (suggestions: Group["suggestions"]) => pick((p) => {
    const clear = suggestions.every((s) => p.has(s.id));
    const next = new Set(p);
    for (const { id } of suggestions) {
      if (clear) next.delete(id);
      else next.add(id);
    }
    return next;
  });
  const dealEdit = (g: Group): DealEdit => {
    const d = g.suggestions.find((s) => s.kind === "deal");
    return deals[g.key] ?? { name: d?.values.name ?? "", amount: d?.values.amount !== undefined ? String(d.values.amount / 100) : "", close: d?.values.closeDate ?? day(g.at + 30 * 86_400_000) };
  };

  const failedRequest = (cause: unknown): undefined => {
    setBusy(null);
    void toast.error(getErrorMessage(cause));
  };

  /** Accept the ticked rows: one create per conversation (create takes one source at a time), the rest go on when one fails. */
  function accept(ids: string[]) {
    if (busy || !session.isActive()) return;
    // A stage change is the deal's own edit, one at a time; everything else is created per conversation below.
    const stageIds = new Set<string>(all.flatMap((g) => g.suggestions.filter((s) => s.kind === "stage" && ids.includes(s.id)).map((s) => s.id)));
    const moved: string[] = [];
    const failed: string[] = [];
    const want = new Set<string>(ids.filter((id) => !stageIds.has(id) && (canCreateDeals || !all.some((g) => g.suggestions.some((s) => s.id === id && s.kind === "deal")))));
    const work = all.map((g) => ({ g, ids: g.suggestions.filter((s) => want.has(s.id)).map((s) => s.id) })).filter((w) => w.ids.length);
    if (!work.length && !stageIds.size) return void toast.error("Only admins and managers create deals. Ask one to add it, or dismiss it.");
    const totals = { companies: 0, people: 0, deals: 0, updated: 0 };
    let joined = 0;
    const skipped: string[] = [];
    function next(index: number): undefined {
      if (index >= work.length) {
        setBusy(null);
        finish();
        return;
      }
      const { g, ids: groupIds } = work[index];
      setBusy(`Accepting ${index + 1} of ${work.length} conversations…`);
      const deal = g.suggestions.find((s) => s.kind === "deal" && want.has(s.id));
      const edit = dealEdit(g);
      void session.run(async (client) => {
        const amount = edit.amount.trim() ? Math.round(Number(typedMoney(edit.amount)) * 100) : undefined;
        if (deal && amount !== undefined && !Number.isFinite(amount)) throw new Error("the deal amount is a number, such as 50000");
        for (const part of packed(g, groupIds)) {
          // A deal brings its conversation's company and people along (server side), so their corrections go too.
          const given = (deal && part.includes(deal.id) ? g.suggestions.map((s) => s.id) : part).filter((id) => websites[id]?.trim()).map((id) => ({ id: id as Id<"callSuggestions">, domain: websites[id]!.trim() }));
          const r = await client.action(api.callSuggestions.create, {
            ids: part as Id<"callSuggestions">[],
            ...(callId ? { alone: true } : {}),
            ...(given.length ? { websites: given } : {}),
            ...(deal && part.includes(deal.id) ? { deal: { name: edit.name, closeDate: edit.close, ...(amount !== undefined ? { amount } : {}) } } : {}),
          });
          totals.companies += r.companies;
          totals.people += r.people;
          totals.updated += r.updated;
          if (r.joined) joined++;
          else if (r.deal) totals.deals++;
          skipped.push(...r.skipped);
        }
      }, () => next(index + 1), (cause) => {
        failed.push(`${g.title}: ${getErrorMessage(cause)}`);
        next(index + 1);
      });
    }
    function finish() {
      pick((p) => new Set([...p].filter((id) => !want.has(id) && !stageIds.has(id))));
      const parts = [
        totals.companies && `${totals.companies} ${totals.companies === 1 ? "company" : "companies"}`,
        totals.people && `${totals.people} ${totals.people === 1 ? "person" : "people"}`,
        totals.deals && `${totals.deals} ${totals.deals === 1 ? "deal" : "deals"}`,
      ].filter(Boolean);
      if (moved.length) void toast.success(moved.length === 1 ? `Moved the deal to ${moved[0]}` : `Moved ${moved.length} deals to their new stage`);
      if (totals.updated) void toast.success(totals.updated === 1 ? "Saved one change" : `Saved ${totals.updated} changes`);
      if (work.length && (parts.length || (!failed.length && !totals.updated))) void toast.success(parts.length ? `Added ${parts.join(", ")}` : "Already in the CRM: linked the conversations to them");
      if (joined) void toast.success(joined === 1 ? "One deal was open already: its people were added to it" : `${joined} deals were open already: their people were added to them`);
      const nextStep = work.flatMap(({ g, ids: done }) => g.suggestions.filter((s) => done.includes(s.id)).flatMap((s) => (s.values.nextStep ? [s.values.nextStep] : [])))[0];
      if (parts.length || joined || totals.updated) onAccepted?.({ ...totals, nextStep: failed.length ? null : nextStep ?? null });
      if (skipped.length) void toast.error(`Not added: ${skipped.slice(0, 5).join(", ")}${skipped.length > 5 ? ` and ${skipped.length - 5} more` : ""}. A person needs a company: give the company's website, find who they are, or dismiss.`);
      if (failed.length) void toast.error(`${failed.length} ${failed.length === 1 ? "conversation" : "conversations"} not added. ${failed[0]}`);
    }

    if (!stageIds.size) return next(0);
    setBusy("Accepting…");
    void session.run(async (client) => {
      for (const id of stageIds) {
        try {
          const r = await client.mutation(api.stageSuggestions.accept, { id: id as Id<"callSuggestions"> });
          if (r.moved) { moved.push(r.stage); if (stageIds.size === 1) announceDealStage(session, r.dealId, r.version); }
          else failed.push(`Stage change: ${r.reason}`);
        } catch (cause) {
          if (!session.isActive()) throw cause;
          failed.push(`Stage change: ${getErrorMessage(cause)}`);
        }
      }
    }, () => next(0), failedRequest);
  }

  function dismissIds(ids: string[]) {
    if (busy || !session.isActive()) return;
    setBusy("Dismissing…");
    void session.run(async (client) => {
      for (const part of chunks(ids, DISMISS_CHUNK)) {
        await client.mutation(api.callSuggestions.dismiss, { ids: part as Id<"callSuggestions">[] });
      }
    }, () => {
      setBusy(null);
      pick((p) => new Set([...p].filter((id) => !ids.includes(id))));
      void toast.success(`Dismissed ${ids.length} ${ids.length === 1 ? "suggestion" : "suggestions"}`);
    }, failedRequest);
  }

  const chip = (active: boolean) => cn("rounded-full border px-2.5 py-0.5 text-xs", active ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground hover:bg-muted");
  const dealCount = all.filter((group) => sourceOf(group) === "deal").length;
  const conversations = all.length - dealCount;
  const sources = [
    conversations && `${conversations} ${conversations === 1 ? "conversation" : "conversations"}`,
    dealCount && `${dealCount} ${dealCount === 1 ? "deal" : "deals"}`,
  ].filter(Boolean).join(" and ");
  const summary = KINDS.map((k) => ({ ...k, n: count(k.value) })).filter((k) => k.n).map((k) => `${k.n} ${k.n === 1 ? k.one : k.many}`).join(", ");
  return (
    <section className={cn("border border-border bg-card", className)} data-testid="call-suggestions">
      {!callId && <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-sm hover:bg-muted/50">
        <span><span className="font-semibold">{dealCount ? "CRM suggestions" : "From your conversations"}</span> <span className="text-muted-foreground">· {summary} from {sources}</span></span>
        <span className="flex items-center gap-1 text-xs text-muted-foreground">{open ? "Hide" : "Review"} {open ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}</span>
      </button>}
      {(open || callId) && (
        <div className={cn(!callId && "border-t border-border")}>
          {!callId && <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border px-4 py-2" data-testid="call-suggestions-filters">
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Source">
              <button type="button" className={chip(source === "all")} aria-pressed={source === "all"} onClick={() => { setSource("all"); setShown(PAGE); }}>All sources · {total}</button>
              {SOURCES.map((src) => bySource(src.value) > 0 && (
                <button key={src.value} type="button" className={chip(source === src.value)} aria-pressed={source === src.value} onClick={() => { setSource(src.value); setShown(PAGE); }}>{src.label} · {bySource(src.value)}</button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Kind">
              <button type="button" className={chip(kind === "all")} aria-pressed={kind === "all"} onClick={() => { setKind("all"); setShown(PAGE); }}>Everything</button>
              {KINDS.map((k) => count(k.value) > 0 && (
                <button key={k.value} type="button" className={chip(kind === k.value)} aria-pressed={kind === k.value} onClick={() => { setKind(k.value); setShown(PAGE); }}>{k.label} · {count(k.value)}</button>
              ))}
            </div>
          </div>}
          <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/30 px-4 py-2 text-sm" data-testid="call-suggestions-bulk">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={allPicked} disabled={Boolean(busy) || !onScreen.length} aria-label="Select all in this filter"
                onChange={() => pick((p) => (allPicked ? new Set([...p].filter((id) => !live.has(id))) : new Set([...p, ...onScreen])))} />
              {selected.length ? `${selected.length} selected` : `Select all ${onScreen.length}`}
            </label>
            <span className="flex-1" />
            {busy && <span className="flex items-center gap-1 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> {busy}</span>}
            <button type="button" disabled={Boolean(busy) || !selected.length} onClick={() => accept(selected)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
              <Plus className="h-4 w-4" /> Accept selected
            </button>
            <button type="button" disabled={Boolean(busy) || !selected.length} onClick={() => dismissIds(selected)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-input px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50">
              <X className="h-4 w-4" /> Dismiss selected
            </button>
          </div>
          {page.length ? page.map(({ group: g, displayed }) => (
            <MeetingSuggestions key={g.key} group={g} displayed={displayed} canCreateDeals={canCreateDeals} canResearch={data.canResearch} busy={Boolean(busy)} picked={picked} toggle={toggle}
              toggleGroup={() => toggleGroup(displayed)}
              websites={websites} setWebsite={(id, d) => setWebsites((w) => ({ ...w, [id]: d }))}
              deal={dealEdit(g)} setDeal={(d) => setDeals((all) => ({ ...all, [g.key]: d }))}
              onFound={(id) => pick((p) => new Set(p).add(id))} />
          )) : <p className="px-4 py-3 text-sm text-muted-foreground">Nothing in this filter.</p>}
          {rows > shown && (
            <button type="button" onClick={() => setShown((n) => n + PAGE)} className="w-full border-t border-border px-4 py-2 text-sm text-muted-foreground hover:bg-muted/50">
              Show {Math.min(PAGE, rows - shown)} more ({rows - shown} not shown)
            </button>
          )}
        </div>
      )}
    </section>
  );
}

const SOURCE_LABEL: Record<Source, string> = { email: "Email", linkedin: "LinkedIn", call: "Call", calendar: "Calendar", deal: "Deal" };

function MeetingSuggestions({ group, displayed, canCreateDeals, canResearch, busy, picked, toggle, toggleGroup, websites, setWebsite, deal, setDeal, onFound }: {
  group: Group; displayed: Group["suggestions"]; canCreateDeals: boolean; canResearch: boolean; busy: boolean; picked: Set<string>;
  toggle: (id: string) => void; toggleGroup: () => void;
  websites: Record<string, string>; setWebsite: (id: string, domain: string) => void;
  deal: DealEdit; setDeal: (d: DealEdit) => void; onFound: (id: string) => void;
}) {
  // A company only named in the meeting (no attendee address behind it): research's match is a best guess to confirm.
  const named = (s: Group["suggestions"][number]) => s.kind === "account" && Boolean(s.evidence);
  const src = sourceOf(group);
  // Only rows on screen: "select all" never picks recommendations hidden behind "Show more".
  const groupSize = displayed.length;
  const pickedCount = displayed.filter((s) => picked.has(s.id)).length;
  const within = group.dealStreamId ? "within deal" : "here";
  const thread = group.dealStreamId
    ? <Link href={recordHref("deal", group.dealStreamId)} className="text-xs text-primary hover:underline">Open deal</Link>
    : group.conversationId
    ? <Link href={conversationHref(group.conversationId)} className="text-xs text-primary hover:underline">Open thread</Link>
    : group.meetingUrl ? <SafeExternalLink href={group.meetingUrl} className="text-xs text-primary hover:underline">Open meeting</SafeExternalLink> : null;
  return (
    <div className="border-b border-border px-4 py-3 last:border-b-0" data-testid="call-suggestions-meeting">
      <div className="flex items-baseline justify-between gap-3">
        <p className="flex min-w-0 items-baseline gap-2 text-sm font-medium">
          {src && <span className="rounded border border-border px-1.5 py-px text-[11px] font-normal text-muted-foreground" data-testid="call-suggestions-source">{SOURCE_LABEL[src]}</span>}
          <span className="truncate">{group.title}</span>
        </p>
        <span className="flex shrink-0 items-baseline gap-2 text-xs text-muted-foreground">{thread}{day(group.at)}</span>
      </div>
      {(group.dealStreamId || displayed.some((s) => s.spoke)) && groupSize > 1 && (
        <label className="mt-2 flex items-center gap-2 text-sm">
          <input type="checkbox" aria-label={`Select all ${within} (${groupSize}): ${group.title}`}
            checked={pickedCount === groupSize} disabled={busy} onChange={toggleGroup}
            ref={(input) => { if (input) input.indeterminate = pickedCount > 0 && pickedCount < groupSize; }} />
          Select all {within} ({groupSize})
        </label>
      )}
      <ul className="mt-2 space-y-2 text-sm">
        {displayed.map((s) => (
          <li key={s.id} className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-1"
              aria-label={s.kind === "stage" ? `Select move to ${s.values.name ?? s.values.stage}` : s.kind === "update" ? `Select ${changeOf(s).field} of ${s.values.name}` : `Select ${s.values.name ?? s.values.email ?? s.values.domain}`}
              checked={picked.has(s.id)}
              disabled={busy}
              onChange={() => toggle(s.id)}
            />
            <div className="min-w-0 flex-1">
              {s.kind === "update" && (
                <p className="break-words"><span className="text-muted-foreground">{changeOf(s).field}{s.values.name && ` of ${s.values.name}`}</span> {changeOf(s).value}</p>
              )}
              {s.kind === "account" && (
                <div>
                  <p><span className="text-muted-foreground">Company</span> {s.values.name} {s.values.domain && <span className="text-muted-foreground">· {s.values.domain}</span>}</p>
                  {(group.dealStreamId ? !s.values.domain && !s.existing : !s.values.domain || named(s)) && (
                    <label className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      {s.values.domain ? "Website (correct it if this is the wrong company):" : "Named in the conversation, not found in public sources. Its website:"}
                      <input aria-label={`${s.values.name} website`} placeholder="acme.com" value={websites[s.id] ?? s.values.domain ?? ""} disabled={busy}
                        onChange={(e) => setWebsite(s.id, e.target.value)}
                        className="w-40 rounded border border-input bg-background px-2 py-1 text-sm text-foreground" />
                    </label>
                  )}
                  {s.research?.status === "found" && s.research.sourceUrl && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Named in the conversation. Best match from public sources: <SafeExternalLink href={s.research.sourceUrl} className="underline underline-offset-2" fallback={hostOf(s.research.sourceUrl)}>{hostOf(s.research.sourceUrl)}</SafeExternalLink>. Tick it once you&apos;ve confirmed it&apos;s the right company.
                    </p>
                  )}
                </div>
              )}
              {s.kind === "contact" && (
                <div>
                  <p>
                    <span className="text-muted-foreground">Person</span> {s.values.name}
                    {s.values.title && <>, {s.values.title}</>}
                    {s.values.companyName && <> at {s.values.companyName}{s.values.domain && <> <span className="text-muted-foreground">({s.values.domain})</span></>}</>}
                    {" "}<span className="text-muted-foreground">· {s.values.email ?? (group.source === "linkedin" ? "on LinkedIn" : "named in the conversation")}</span>
                    {safeHttpUrl(s.values.linkedinUrl) && <> · <SafeExternalLink href={s.values.linkedinUrl} className="underline underline-offset-2">LinkedIn</SafeExternalLink></>}
                  </p>
                  {s.spoke && <p className="mt-0.5 text-xs text-muted-foreground">{lastSpoke(s.spoke)}</p>}
                  {!s.values.email && s.research?.status === "not_found" && (
                    <p className="mt-1 text-xs text-muted-foreground">Only the name the conversation used: public sources didn&apos;t confirm their full name. Check before adding.</p>
                  )}
                  {!s.values.domain && (!s.values.email || s.spoke) && !group.hasCompany && !(group.callId && s.values.companyName && group.suggestions.some((x) => x.kind === "account" && picked.has(x.id))) && (
                    <label className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      No company yet. Their company&apos;s website:
                      <input aria-label={`${s.values.name} company website`} placeholder="acme.com" value={websites[s.id] ?? ""} disabled={busy}
                        onChange={(e) => setWebsite(s.id, e.target.value)}
                        className="w-40 rounded border border-input bg-background px-2 py-1 text-sm text-foreground" />
                    </label>
                  )}
                  {!s.values.domain && s.values.email && !group.dealStreamId && (canResearch || !s.spoke) && (
                    <IntegrationGate feature="chatgpt"><PersonResearch id={s.id} brief={Boolean(s.spoke)} notFound={s.research?.status === "not_found"} onFound={() => onFound(s.id)} /></IntegrationGate>
                  )}
                  {s.research?.status === "found" && s.research.sourceUrl && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Found from public sources: <SafeExternalLink href={s.research.sourceUrl} className="underline underline-offset-2" fallback={hostOf(s.research.sourceUrl)}>{hostOf(s.research.sourceUrl)}</SafeExternalLink>. Check it&apos;s the right person.
                    </p>
                  )}
                </div>
              )}
              {s.kind === "deal" && (
                <div>
                  <p>
                    <span className="text-muted-foreground">Deal</span>{" "}
                    {canCreateDeals ? "" : <span className="text-xs text-muted-foreground">(only admins and managers create deals)</span>}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-2">
                    <input aria-label="Deal name" value={deal.name} onChange={(e) => setDeal({ ...deal, name: e.target.value })} disabled={busy || !canCreateDeals} className="w-64 rounded border border-input bg-background px-2 py-1 text-sm" />
                    <input aria-label="Deal amount" inputMode="decimal" placeholder="Amount" value={deal.amount} onChange={(e) => setDeal({ ...deal, amount: e.target.value })} disabled={busy || !canCreateDeals} className="w-28 rounded border border-input bg-background px-2 py-1 text-sm" />
                    <input aria-label="Deal close date" type="date" value={deal.close} onChange={(e) => setDeal({ ...deal, close: e.target.value })} disabled={busy || !canCreateDeals} className="rounded border border-input bg-background px-2 py-1 text-sm" />
                  </div>
                  {s.values.nextStep && <p className="mt-1 break-words"><span className="text-muted-foreground">Next step</span> {s.values.nextStep}</p>}
                  {s.values.amount !== undefined && <p className="mt-1 text-xs text-muted-foreground">Amount said in the conversation: {formatCurrency(s.values.amount)}</p>}
                </div>
              )}
              {s.kind === "stage" && (
                <p><span className="text-muted-foreground">Stage</span> Move this deal to <span className="font-medium">{s.values.name ?? s.values.stage}</span></p>
              )}
              {s.kind === "stage"
                ? <ProposalEvidence via={s.via} evidence={s.evidence ? `“${s.evidence}”` : null} link={s.link} />
                : group.dealStreamId
                ? <ProposalEvidence via={s.via} evidence={`${s.existing ? "Link from your CRM. " : "New record. "}${s.evidence ?? ""}`} link={s.link} />
                : (s.evidence ?? s.research?.quote) && <p className="mt-1 border-l-2 border-border pl-2 text-xs italic text-muted-foreground">“{s.evidence ?? s.research?.quote}”{s.link?.href && <> <Link href={s.link.href} className="not-italic text-primary hover:underline">Open that thread</Link></>}</p>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

const hostOf = (url: string) => {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
};

/** A person on personal email with no company yet: research who they are, on the caller's ChatGPT plan. */
function PersonResearch({ id, notFound, onFound, linkedin = false, brief = false }: { id: string; /** The row says already that they have no company. */ brief?: boolean; notFound: boolean; onFound: () => void; linkedin?: boolean }) {
  const session = useViewerSession();
  const toast = viewerToast(session);
  const [busy, setBusy] = useState(false);
  return (
    <p className="mt-1 text-xs text-muted-foreground">
      {notFound ? (linkedin ? "Couldn't place their company from public sources. " : "Couldn't tell who this is from public sources. ") : linkedin || brief ? "" : "Personal email, no company yet. "}
      <button type="button" disabled={busy} className="underline underline-offset-2 disabled:opacity-50"
        onClick={() => {
          if (!session.isActive()) return;
          setBusy(true);
          void session.run((client) => client.action(api.callSuggestionActions.identify, { id: id as Id<"callSuggestions"> }),
            (r) => {
              setBusy(false);
              if (r.found) {
                onFound();
                void toast.success(`Found them at ${r.companyName}`);
              } else void toast.error(linkedin ? "Couldn't place their company from public sources" : "Couldn't tell who this is from public sources");
            }, (cause) => { setBusy(false); void toast.error(getErrorMessage(cause)); });
        }}>
        {busy ? "Searching…" : notFound ? "Try again" : linkedin ? "Find their company" : "Find who this is"}
      </button>
    </p>
  );
}
