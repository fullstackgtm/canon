"use client";

/** One company across several websites, on the Duplicates page: put under a parent company, one group at a time or all at once. */
import { useRef, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { Network } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { DuplicateCard } from "../../../convex/duplicates";
import { SelectField } from "@/components/ui/select";
import { useViewerSession } from "@/components/shell/viewer-session";
import { plural } from "@/lib/plural";
import type { ViewerClient } from "@/lib/viewer-session";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import { newIdempotencyKey } from "./crm-ui";

type Parent = NonNullable<NonNullable<DuplicateCard["family"]>["parent"]>;
type Grouped = FunctionReturnType<typeof api.duplicates.group>;
type Choice = { card: DuplicateCard; parent: Parent };
/** Groups put under a parent side by side. */
const AT_ONCE = 4;
const ADD = "add";
const keyOf = (card: DuplicateCard) => card.ids.join("|");

/** Run `work` over `items`, a few at a time. */
async function each<T>(items: readonly T[], work: (item: T) => Promise<void>) {
  const left = [...items];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { for (let item = left.shift(); item; item = left.shift()) await work(item); }));
}

/** Group and undo, for the page's cards: `gone` takes grouped cards off the list, `reload` reads it again. */
export function useFamilies({ gone, reload }: { gone: (cards: readonly DuplicateCard[]) => void; reload: () => Promise<void> }) {
  const session = useViewerSession();
  const [done, setDone] = useState<{ of: number; count: number } | null>(null);
  /** The parent picked on a card, over the suggested one. */
  const [picked, setPicked] = useState<Record<string, string>>({});
  const running = useRef(false);

  async function run<T>(of: number, work: (client: ViewerClient) => Promise<T>, after: (value: T) => undefined) {
    // The message's Undo stays there to press again while the first press works.
    if (running.current) return;
    running.current = true;
    setDone({ of, count: 0 });
    let busy = true;
    const free = () => { if (!busy) return; busy = false; running.current = false; setDone(null); };
    try {
      // Free before `after` offers Undo: the list is read again below, and a press meanwhile must count.
      await session.run(work, (value) => { free(); return after(value); }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
      free();
      await reload();
    } finally {
      free();
    }
  }
  const step = () => setDone((d) => d && { ...d, count: d.count + 1 });

  const undo = (made: readonly Grouped[]) => void run(made.length, async (client) => {
    const failed: unknown[] = [];
    await each(made, async ({ parentId, placed, added }) => {
      try {
        await client.action(api.duplicates.ungroup, { parentId, placed });
        if (added) {
          const { results: [archived] } = await client.action(api.records.bulkRegister, { object: "account", op: "delete", ids: [parentId], batchKey: newIdempotencyKey() });
          if (archived?.result.status === "invalid") throw new Error(archived.result.errors?.[0]?.message ?? "The parent Canon added is still there");
        }
      } catch (cause) { failed.push(cause); }
      step();
    });
    return failed;
  }, (failed) => {
    const undone = made.length - failed.length;
    if (undone) void viewerToast(session).success(undone === 1 ? "Put back as it was" : `${undone.toLocaleString()} groups put back as they were`);
    if (failed.length) void viewerToast(session).error(getErrorMessage(failed[0]));
  });

  const group = (choices: readonly Choice[]) => void run(choices.length, async (client) => {
    const made: Grouped[] = [];
    const cards: DuplicateCard[] = [];
    const failed: unknown[] = [];
    await each(choices, async ({ card, parent }) => {
      try {
        made.push(await client.action(api.duplicates.group, { ids: card.ids, parent, idempotencyKey: newIdempotencyKey() }));
        cards.push(card);
      } catch (cause) { failed.push(cause); }
      step();
    });
    return { made, cards, failed };
  }, ({ made, cards, failed }) => {
    if (made.length) {
      gone(cards);
      const placed = made.reduce((n, m) => n + m.placed.length, 0);
      void viewerToast(session).success(made.length === 1 ? `${plural(placed, "company", "companies")} put under a parent` : `${made.length.toLocaleString()} groups put under their parents`,
        { action: { label: "Undo", onClick: () => undo(made) }, duration: 12_000 });
    }
    if (failed.length) void viewerToast(session).error(failed.length === 1 ? getErrorMessage(failed[0]) : `${failed.length.toLocaleString()} groups are still here: ${getErrorMessage(failed[0])}`);
  });

  /** What a card's parent select shows, and the parent it stands for. */
  const chosen = (card: DuplicateCard): { value: string; parent: Parent | null } => {
    const suggested = card.family?.parent ?? null;
    const value = picked[keyOf(card)] ?? (suggested ? ("id" in suggested ? suggested.id : ADD) : "");
    return { value, parent: value === ADD ? suggested : value ? { id: value } : null };
  };
  const pick = (card: DuplicateCard, value: string) => setPicked((all) => ({ ...all, [keyOf(card)]: value }));

  return { group, done, chosen, pick };
}

/** All the groups that have a parent, suggested or picked, in one press. */
export function FamiliesBar({ cards, families }: { cards: readonly DuplicateCard[]; families: ReturnType<typeof useFamilies> }) {
  const clear = cards.flatMap((card): Choice[] => { const parent = card.family && families.chosen(card).parent; return parent ? [{ card, parent }] : []; });
  if (clear.length < 2) return null;
  const { done } = families;
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border border-border p-4">
      <div className="min-w-0 flex-1 basis-72 text-sm">
        <p className="font-medium">{clear.length.toLocaleString()} groups are one company on several websites</p>
        <p className="mt-1 text-xs text-muted-foreground">Regional sites and brands go under one parent company, and keep their own people, deals and history. Canon adds the parent where you don&rsquo;t have it. You can undo it.</p>
      </div>
      <button type="button" className="view-action view-action-primary shrink-0" disabled={done !== null} onClick={() => families.group(clear)}>
        <Network className="size-3.5" /> <span aria-live="polite">{done && done.of > 1 ? `${done.count.toLocaleString()} of ${done.of.toLocaleString()}…` : `Group all ${clear.length.toLocaleString()}`}</span>
      </button>
    </div>
  );
}

/** Which company goes on top of a group, and the press that does it. */
export function FamilyChoice({ card, families }: { card: DuplicateCard; families: ReturnType<typeof useFamilies> }) {
  const suggested = card.family!.parent;
  const { value, parent } = families.chosen(card);
  const options = [
    ...(suggested && "add" in suggested ? [{ value: ADD, label: `New: ${suggested.add.name} (${suggested.add.domain})` }] : []),
    ...card.members.map((m) => ({ value: m.id, label: m.subtitle ? `${m.title} (${m.subtitle.split(" · ")[0]})` : m.title })),
  ];
  return (
    <div className="mb-3 flex flex-wrap items-end gap-2">
      <div className="min-w-0 flex-1 basis-60">
        <p className="mb-1 text-xs text-muted-foreground" id={`parent-${card.ids[0]}`}>Parent company</p>
        <SelectField size="default" className="w-full" aria-labelledby={`parent-${card.ids[0]}`} value={value} onValueChange={(next) => families.pick(card, next)} options={options} placeholder="Choose the parent" />
      </div>
      <button type="button" className="view-action view-action-primary shrink-0" disabled={!parent || families.done !== null} onClick={() => families.group([{ card, parent: parent! }])}>
        <Network className="size-3.5" /> Group under it
      </button>
    </div>
  );
}
