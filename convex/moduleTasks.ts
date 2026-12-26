/**
 * What the modules ask a member to do (`dueTasks.v1`, modules/kernel/interfaces.ts), for Home, My work and canon_home:
 * every module that is on and offers it, read as the caller through its own scope, so each member sees their own.
 */
import { v } from "convex/values";
import { internalQuery, query } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import { conforms } from "../modules/kernel/interfaces.ts";
import { namesReview } from "../modules/kernel/reviews.ts";
import { currentContact } from "./dealCommittee";
import { calendarDay } from "./dealReview";
import { overdueFrom } from "./lib/callList";
import { cuttingOver, moduleScopeCaller, type ModuleDoc, type ModuleScope } from "./lib/modules/scope";
import { enabledModules } from "./lib/modules/packages";

const DUE = "dueTasks.v1";
/** Tasks of one module counted, and tasks listed over all of them. */
const COUNTED = 200;
export const MODULE_TASKS_LISTED = 50;

export type ModuleTask = {
  /** `<module>|<key>`: what the message box on a person's page takes as `draft`. */
  id: string; module: string; key: string; version: number;
  contactId: string; dueDate: string; kind: string; note: string | null;
  /** The plan it belongs to, as it is called there. */
  plan: string | null;
  /** The message box opens with the email it asks for. */
  drafted: boolean;
  /** The move that ticks it off, when the caller may make it now. */
  done: { machine: string; name: string } | null;
};
/** `more`: due and not listed. */
export type ModuleTasks = { rows: ModuleTask[]; more: number };

const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);

/** The plain move called `done` on these docs: one that asks for nothing and sends nothing, which the module's own page shows first. */
function doneOf({ manifest, admission }: ModuleScope, collection: string): ModuleTask["done"] {
  for (const [machine, { collection: of, transitions: { done } }] of Object.entries(manifest.machines ?? {})) {
    if (of === collection && done && !done.args && !done.confirm && !done.review && !done.evidence && !done.effects?.some((fx) => "send" in fx) && !admission(done)) return { machine, name: "done" };
  }
  return null;
}

const idOf = ({ moduleId }: ModuleScope, { key }: ModuleDoc) => `${moduleId}|${key}`;

/** One task as Home lists it. Only what the module hands over (`fields`) is read of it. */
async function listed(ctx: QueryCtx, scope: ModuleScope, collection: string, doc: ModuleDoc): Promise<ModuleTask> {
  const { key, version } = doc, data = Object.fromEntries(scope.manifest.provides![DUE]!.fields.map((f) => [f, doc.data[f]]));
  const done = doneOf(scope, collection), ref = scope.manifest.collections[collection]!.schema.value.sequence?.fieldType;
  const plan = text(data.sequence);
  const [contactId, blocked, labels] = await Promise.all([
    currentContact(ctx, scope.orgId, String(data.contact)), done && scope.blocked(done.machine, done.name, key), plan && ref?.type === "ref" ? scope.refLabels([{ ref, id: plan }]) : {} as Record<string, string>,
  ]);
  return {
    id: idOf(scope, doc), module: scope.moduleId, key, version, contactId: contactId ?? String(data.contact), dueDate: String(data.dueDay), kind: String(data.kind), note: text(data.note),
    plan: Object.values(labels)[0] ?? null, drafted: data.kind === "manual_email" && namesReview(scope.manifest, "sequence.variables.v1"), done: blocked ? null : done,
  };
}

/** The caller's own that are due, the longest overdue first. */
async function dueNow(ctx: QueryCtx, today: string) {
  const to = calendarDay(today), from = overdueFrom(Date.parse(to));
  const caller = await moduleScopeCaller(ctx);
  if (!caller) return [];
  const providers = (await enabledModules(ctx, caller.user.orgId)).filter(({ pkg, manifest }) => conforms(manifest, DUE) && !cuttingOver(pkg));
  const read = await Promise.all(providers.map(async ({ pkg, manifest }) => {
    const scope = await caller.enabledScope(pkg), { view } = manifest.provides![DUE]!;
    const docs = scope ? (await scope.pageRows(view, { from, to }, COUNTED)).docs : [];
    // Theirs to do and due, whatever else the module's view shows them.
    return docs.flatMap((doc) => {
      const day = String(doc.data.dueDay);
      return doc.owner === scope!.userId && /^\d{4}-\d\d-\d\d$/.test(day) && day >= from && day <= to ? [{ doc, day, scope: scope!, collection: manifest.views[view]!.collection }] : [];
    });
  }));
  return read.flat().sort((a, b) => a.day.localeCompare(b.day));
}

/** The caller's calendar day (YYYY-MM-DD). */
const args = { today: v.string() };

/** Which are due, for a page to follow. Who each is about comes from followUps.forHome, which checks they may see them. */
export const due = query({
  args,
  handler: async (ctx, { today }): Promise<Pick<ModuleTask, "id" | "version">[]> => (await dueNow(ctx, today)).map(({ doc, scope }) => ({ id: idOf(scope, doc), version: doc.version })),
});

export const list = internalQuery({
  args,
  handler: async (ctx, { today }): Promise<ModuleTasks> => {
    const all = await dueNow(ctx, today);
    const rows = await Promise.all(all.slice(0, MODULE_TASKS_LISTED).map(({ doc, scope, collection }) => listed(ctx, scope, collection, doc)));
    return { rows, more: all.length - rows.length };
  },
});
