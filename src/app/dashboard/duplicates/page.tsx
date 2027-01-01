"use client";

import { useObjectLabels } from "@/components/records/object-labels";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAction, useMutation, usePaginatedQuery, useQuery } from "convex/react";
import { Copy, GitMerge, X } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import type { DuplicateCard, DuplicatesView } from "../../../../convex/duplicates";
import { FamiliesBar, FamilyChoice, useFamilies } from "@/components/crm/company-families";
import { DealTwins } from "@/components/crm/deal-twins";
import { EmptyState, LoadingRows, ViewFrame } from "@/components/dashboard";
import { MergeDialog } from "@/components/records/merge-dialog";
import { RecordLink } from "@/components/records/record-context";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useHeldRemovals } from "@/components/records/use-related-changes";
import { toast } from "@/lib/toast";
import { useUrlState } from "@/lib/url-state";
import { cn, getErrorMessage } from "@/lib/utils";

type PartyObject = "account" | "contact";

const btn = "inline-flex items-center gap-1 border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50";

const REASON_LABEL: Record<string, string> = {
  email: "Same email",
  linkedin: "Same LinkedIn",
  domain: "Same domain",
  name_at_company: "Same name at the same company",
  name: "Same name",
  domain_family: "Related websites",
};

/** Most records one merge takes (convex/lib/objects/duplicates.ts, GROUP_IDS_MAX). */
const MERGE_RECORDS_MAX = 9;

const TABS: ReadonlyArray<{ object: PartyObject | "deal"; label: string }> = [
  { object: "account", label: "Companies" },
  { object: "contact", label: "People" },
  { object: "deal", label: "Opportunities" },
];

function MergePeople({ ids, labels, past }: { ids: string[]; labels: string[]; past?: boolean }) {
  return ids.map((id, i) => (
    <p key={id} className="break-words">
      {i === 0 ? (past ? "Kept" : "Keep") : (past ? "Merged" : "Merge")} ·{" "}
      <RecordLink object="contact" id={id} className="underline">{labels[i]}</RecordLink>
    </p>
  ));
}

function AutomaticMerges({ reload }: { reload: () => Promise<void> }) {
  const state = useQuery(api.nightlyMerges.status);
  const history = usePaginatedQuery(api.nightlyMerges.history, state ? {} : "skip", { initialNumItems: 5 });
  const setEnabled = useMutation(api.nightlyMerges.setEnabled);
  const undo = useAction(api.recordMerges.undo);
  const [busy, setBusy] = useState(false);
  if (!state) return null;
  const { run, notice, enabled } = state;

  async function change(mergeId?: string) {
    setBusy(true);
    try {
      if (mergeId) {
        await undo({ mergeId });
        void toast.success("Merge undone. Canon won't merge these two on its own again.");
        await reload();
      } else await setEnabled({ enabled: !enabled });
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mb-6 space-y-3 border border-border p-4 text-xs" aria-label="Automatic merges">
      <button type="button" role="switch" aria-checked={enabled} disabled={busy} onClick={() => void change()}
        className="flex items-center gap-3 text-left text-sm font-medium disabled:opacity-50">
        <span className={cn("flex h-5 w-9 shrink-0 items-center rounded-full p-0.5", enabled ? "justify-end bg-primary" : "bg-muted-foreground")}>
          <span className="size-4 rounded-full bg-background" />
        </span>
        Merge exact duplicates by itself
      </button>
      <p>Each night, Canon merges untouched copies only when the name, current company and LinkedIn profile or personal email match and no details would be lost. Every group is listed here for at least three days first. Canon merges at most 50 people in seven days, fewer in a small workspace.</p>
      {notice && notice.plans.length > 0 && (
        <details>
          <summary className="cursor-pointer font-medium">Review {notice.plans.length} {notice.plans.length === 1 ? "group" : "groups"} Canon plans to merge from {new Date(notice.after).toLocaleDateString()}</summary>
          <ul className="mt-2 max-h-60 space-y-2 overflow-auto">
            {notice.plans.map(p => (
              <li key={p.survivorId} className="break-all">
                <MergePeople ids={[p.survivorId, ...p.loserIds]} labels={p.labels ?? [p.name, ...p.loserIds.map(() => p.name)]} />
              </li>
            ))}
          </ul>
        </details>
      )}
      <div aria-live="polite" className="text-muted-foreground">
        {run ? (
          <>
            <p>{run.phase === "done" ? "Last run" : "Running"} · {new Date(run.startedAt).toLocaleString()} · {run.merged} {run.merged === 1 ? "group" : "groups"} merged · {run.skipped} {run.skipped === 1 ? "group" : "groups"} skipped · {run.failed} {run.failed === 1 ? "error" : "errors"}</p>
            {run.reason && <p className="font-medium text-foreground">{run.reason}</p>}
            {run.partial && <p>Canon checks up to 200 groups per night.</p>}
            {run.lastSkip && <p>Last group skipped · {run.lastSkip}</p>}
          </>
        ) : "No runs yet."}
      </div>
      <h2 className="border-t border-border pt-3 text-sm font-medium">Merged automatically</h2>
      {history.status === "Exhausted" && !history.results.length && <p className="text-muted-foreground">No automatic merges yet.</p>}
      <ul className="divide-y divide-border">
        {history.results.map(m => (
          <li key={m._id} className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0 break-words">
              <MergePeople past ids={[m.survivorId, ...m.losers.map(l => l.id)]} labels={m.labels ?? [m.losers[0].title, ...m.losers.map(l => l.title)]} />
              <span className="text-muted-foreground">{new Date(m.at).toLocaleString()}</span>
              <p>Same {m.rule === "linkedin" ? "LinkedIn profile" : "personal email"}, same name, same company</p>
            </div>
            {m.undone ? <span className="text-muted-foreground">Undone</span> :
              <button type="button" className={btn} disabled={busy} onClick={() => void change(m.mergeId)}>Undo</button>}
          </li>
        ))}
      </ul>
      {history.status === "CanLoadMore" && <button type="button" className={btn} onClick={() => history.loadMore(5)}>Older merges</button>}
    </section>
  );
}

function DuplicatesPage() {
  const names = useObjectLabels();
  const { mine } = useViewerSnapshot();
  const [url, setUrl] = useUrlState({ object: "account" });
  const tabs = TABS.filter((t) => t.object !== "deal" || mine.objects.deal?.read);
  const object = tabs.find((t) => t.object === url.object)?.object ?? "account";
  return (
    <ViewFrame
      title="Duplicates"
      actions={[{ id: "data-health", label: "Data health", href: "/dashboard/data-health" }]}
      description={object === "deal" ? "What you already had next to what your CRM brought. Join the two when they are one, or say they are different and Canon won't ask again."
        : "Records that look like the same company or person, strongest match first. Merge a group into one record, put one company's regional sites and brands under a parent, or mark a group as separate and it stays out of this list."}
      controls={
        <div role="tablist" aria-label="Duplicates of" className="flex">
          {tabs.map((t) => (
            <button
              key={t.object}
              type="button"
              role="tab"
              aria-selected={object === t.object}
              onClick={() => setUrl({ object: t.object })}
              className={cn("px-4 py-2 text-xs font-medium", object === t.object ? "border-b-2 border-primary text-foreground" : "text-muted-foreground hover:text-foreground")}
            >
              {names(t.object)?.pluralLabel ?? t.label}
            </button>
          ))}
        </div>
      }
    >
      {object === "deal" ? <DealTwins key={mine.scope} /> : <PartyDuplicates key={object} object={object} />}
    </ViewFrame>
  );
}

function PartyDuplicates({ object }: { object: PartyObject }) {
  const session = useViewerSession();
  const dismiss = useAction(api.duplicates.dismiss);
  const [view, setView] = useState<DuplicatesView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [merging, setMerging] = useState<readonly string[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Each load is numbered: switching between companies and people while one is out drops the late answer, so a list
  // of one kind never shows under the other's tab.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const request = ++latest.current;
    await session.run((client) => client.action(api.duplicates.list, { object }), (next) => {
      if (request !== latest.current) return;
      setView(next);
      setError(null);
    }, (cause) => { if (request === latest.current) setError(getErrorMessage(cause)); });
  }, [session, object]);

  useEffect(() => {
    setView(null);
    setError(null);
    void load();
    const counter = latest;
    return () => { counter.current++; };
  }, [load]);

  // Groups a merge took, held off the page until a read no longer lists them: the read that follows a merge can still
  // list its losers until the record service has it (pending-edits.ts).
  const listed = useMemo(() => (view ? view.cards.map((card) => ({ id: card.ids.join("|"), card })) : null), [view]);
  const held = useHeldRemovals("cards", listed, object, load);
  const cards = (held.shown ?? []).map((c) => c.card);
  const count = Math.max(0, (view?.count ?? 0) - held.removed);

  const families = useFamilies({ gone: (gone) => held.remove(gone.map((card) => card.ids.join("|"))), reload: load });

  async function dismissGroup(card: DuplicateCard) {
    const key = card.ids.join("|");
    setBusy(key);
    try {
      await dismiss({ object, ids: card.ids });
      void toast.success(card.family ? "Marked as not related. It will not come back." : "Marked as not duplicates. It will not come back.");
      await load();
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  const noun = object === "account" ? "companies" : "people";
  return (
    <>
      {object === "contact" && <AutomaticMerges reload={load} />}
      {error ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : view === null ? (
        <LoadingRows />
      ) : cards.length === 0 ? (
        <EmptyState icon={Copy} title={`No duplicate ${noun}`} description={`Nothing in your ${noun} looks like the same record twice. This list updates as records come in.`} />
      ) : (
        <>
          <p className="mb-4 text-xs font-medium text-muted-foreground" aria-live="polite">
            {count.toLocaleString()}{view.exact ? "" : "+"} {count === 1 ? "group" : "groups"} to review
          </p>
          {view.canAct && <FamiliesBar cards={cards} families={families} />}
          <ul className="space-y-3">
            {cards.map((card) => {
              const key = card.ids.join("|");
              return (
                <li key={key} className="border border-border p-4" aria-label={`Duplicate group: ${card.members.map((m) => m.title).join(", ")}`}>
                  <div className="mb-3 flex flex-wrap items-center gap-2">
                    {card.matches.map((m) => (
                      <span key={m.reason} className="border border-border bg-muted px-2 py-0.5 text-xs font-medium" title={m.value}>
                        {REASON_LABEL[m.reason] ?? m.reason}
                        <span className="ml-1 normal-case tracking-normal text-muted-foreground">{m.value}</span>
                      </span>
                    ))}
                  </div>
                  <ul className="mb-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {card.members.map((m) => (
                      <li key={m.id} className="min-w-0">
                        <p className="truncate text-sm font-medium"><RecordLink object={object} id={m.id} className="hover:underline">{m.title}</RecordLink></p>
                        <p className="truncate text-xs text-muted-foreground">{m.subtitle || "—"}</p>
                      </li>
                    ))}
                  </ul>
                  {card.size > card.members.length && (
                    <p className="mb-3 text-xs text-muted-foreground">{card.size} records match; this {card.family ? "takes" : "merge takes"} the first {card.members.length}.</p>
                  )}
                  {view.canAct && card.family && <FamilyChoice card={card} families={families} />}
                  {view.canAct ? (
                    <div className="flex gap-2">
                      {card.ids.length <= MERGE_RECORDS_MAX && <button type="button" className={btn} disabled={busy === key || families.done !== null} onClick={() => setMerging(card.ids)}><GitMerge className="h-3 w-3" /> {card.family ? "Merge into one" : "Merge"}</button>}
                      <button type="button" className={btn} disabled={busy === key || families.done !== null} onClick={() => void dismissGroup(card)}><X className="h-3 w-3" /> {card.family ? "Not related" : "Not duplicates"}</button>
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">Only admins and managers can merge or dismiss.</p>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}

      {merging && (
        <MergeDialog
          object={object}
          ids={merging}
          onClose={() => setMerging(null)}
          onMerged={() => {
            held.remove([merging.join("|")]);
            setMerging(null);
            void load();
          }}
        />
      )}
    </>
  );
}

export default function Page() {
  return (
    <Suspense fallback={<ViewFrame title="Duplicates"><LoadingRows /></ViewFrame>}>
      <DuplicatesPage />
    </Suspense>
  );
}
