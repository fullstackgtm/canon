/**
 * An account's or contact's tasks, notes, calls and meetings: the records whose
 * `accountId` or `contactId` lookup names it, read from each object's projection
 * with one bounded list.
 * Pure: the caller passes the record client.
 */
import type { ListResponse, ListRow, ProjectedThrough } from "./objects/listSpec";
import type { FieldValue } from "./objects/registry";
import { lowestThrough } from "./collections.ts";
import type { ListBatchItem, RecordClient } from "./recordClient";
import type { ModuleActivity as DeclaredModuleActivity } from "../../modules/kernel/activities.ts";

export const ACTIVITY_OBJECTS = ["note", "task", "call", "meeting"] as const;
export type ActivityObject = (typeof ACTIVITY_OBJECTS)[number];
export const ACTIVITY_COMPOSER_KINDS = [...ACTIVITY_OBJECTS, "email"] as const;
export type ActivityComposerKind = (typeof ACTIVITY_COMPOSER_KINDS)[number];

/** Activities read per object. */
export const ACTIVITIES_PER_OBJECT = 50;

/** A record an activity is about. `name` is its title as the register lists it. */
export const ACTIVITY_TARGET_OBJECTS = ["account", "contact", "deal", "lead"] as const;
export type TargetObject = (typeof ACTIVITY_TARGET_OBJECTS)[number];
export type ActivityTarget = { object: TargetObject; id: string; name: string };

/** `targets` is set when a timeline names the records an activity is about (convex/activityTargets.ts). */
type Common = { id: string; at: number; ownerId: string | null; targets?: ActivityTarget[] };

export type ModuleActivity = Common & DeclaredModuleActivity;
export type ModuleActivityRef = { object: "account" | "contact"; id: string } | { object: "deal"; id: string; dealId: string };
export type ModuleActivityRow = { activity: ModuleActivity; createdAt: number; refs: ModuleActivityRef[] };

/** What an id names: the register's ids carry a prefix; a deal's or a lead's is its stream id, so an unprefixed id is read as a deal (targetNames tells the two apart). */
export const targetObjectOf = (id: string): "account" | "contact" | "deal" => (id.startsWith("acc_") ? "account" : id.startsWith("con_") ? "contact" : "deal");

/** One activity on a timeline. `at` places it: a call's time, a meeting's start, else when it was logged. `version`: the record's, for an edit that must not cross another. */
export type Activity =
  | ModuleActivity
  | (Common & { kind: "note"; body: string })
  | (Common & { kind: "task"; subject: string; dueDate: string | null; status: string | null; version?: number })
  | (Common & { kind: "call"; subject: string | null; outcome: string | null; notes?: string })
  | (Common & { kind: "meeting"; title: string; startAt: number; outcome?: string; version?: number });
export type LedgerActivity = Exclude<Activity, ModuleActivity>;

const text = (v: FieldValue | undefined) => (typeof v === "string" && v !== "" ? v : null);
const time = (v: FieldValue | undefined) => (typeof v === "number" ? v : null);

export function activityOf(object: ActivityObject, row: ListRow): LedgerActivity {
  const v = row.values;
  const common = { id: row.id, ownerId: text(v.ownerId) };
  switch (object) {
    case "note":
      return { ...common, kind: "note", at: row.createdAt, body: text(v.body) ?? row.title };
    case "task":
      return { ...common, kind: "task", at: row.createdAt, subject: text(v.subject) ?? row.title, dueDate: text(v.dueDate), status: text(v.status), version: row.version };
    case "call": {
      const notes = text(v.notes);
      return { ...common, kind: "call", at: time(v.callAt) ?? row.createdAt, subject: text(v.subject), outcome: text(v.outcome), ...(notes ? { notes } : {}) };
    }
    case "meeting": {
      const startAt = time(v.startAt) ?? row.createdAt;
      const outcome = text(v.outcome);
      return { ...common, kind: "meeting", at: startAt, title: text(v.title) ?? row.title, startAt, ...(outcome ? { outcome } : {}), version: row.version };
    }
  }
}

/** How to find activities: by a lookup naming a record, or by their own ids. `id` is a register id, a deal's stream id, or a list of them. */
export type ActivityLink = { field: "accountId" | "contactId" | "dealId" | "id"; id: string | readonly string[] };

/** The records each activity names in its lookups, by activity id. */
export type LookupTargets = Record<string, string[]>;

const activityFields: Record<ActivityObject, string[]> = {
  note: ["body"],
  task: ["subject", "dueDate", "status"],
  call: ["callAt", "subject", "outcome", "notes"],
  meeting: ["startAt", "title", "outcome"],
};

/** Whether the caller may not read the lookup `field` of an activity `object`. */
type HiddenLink = (object: ActivityObject, field: ActivityLink["field"]) => boolean;

function activityQueries(link: ActivityLink, hidden: HiddenLink = () => false) {
  if (typeof link.id !== "string" && !link.id.length) return [];
  const filter = typeof link.id === "string" ? { field: link.field, op: "eq" as const, value: link.id } : { field: link.field, op: "in" as const, value: [...link.id] };
  return ACTIVITY_OBJECTS.filter((object) => !hidden(object, link.field)).map((object) => ({ kind: "projection" as const, object, body: {
    fields: ["ownerId", "accountId", "contactId", "dealId", ...activityFields[object]], skipCount: true,
    filter: [filter], sort: { field: "createdAt", dir: "desc" as const }, limit: ACTIVITIES_PER_OBJECT,
  } }));
}

function activityPage(pages: ListResponse[], objects: readonly ActivityObject[]): { activities: LedgerActivity[]; projectedThrough: ProjectedThrough; lookups: LookupTargets; truncated: boolean } {
  const rows = objects.flatMap((object, i) => pages[i]?.rows.map((row) => ({ object, row })) ?? []);
  const lookups = Object.fromEntries(rows.map(({ row }) => [row.id, (["accountId", "contactId", "dealId"] as const).flatMap((f) => text(row.values[f]) ?? [])]));
  return { activities: rows.map(({ object, row }) => activityOf(object, row)), projectedThrough: lowestThrough(pages.map((p) => p.projectedThrough)), lookups, truncated: pages.some((p) => p.nextCursor || p.rows.length >= ACTIVITIES_PER_OBJECT || p.total > p.rows.length) };
}

/**
 * The lists that find `links`' activities, and how to read their pages, for a caller that sends them in a batch with
 * others. One page per link, so each lookup retains its own per-object limit and projection cursor. A lookup the caller
 * may not read (`hidden`) is not asked of that object: the list would refuse it, and with it the whole batch.
 */
export function activityReads(links: ActivityLink[], hidden?: HiddenLink) {
  const groups = links.map((link) => activityQueries(link, hidden));
  return {
    queries: groups.flat() as ListBatchItem[],
    pagesOf(pages: ListResponse[]) {
      let offset = 0;
      return groups.map((group) => activityPage(pages.slice(offset, offset += group.length), group.map((q) => q.object)));
    },
  };
}

export async function linkedActivityPages(client: Pick<RecordClient, "listBatch">, ws: string, links: ActivityLink[]) {
  const reads = activityReads(links);
  return reads.pagesOf(reads.queries.length ? await client.listBatch(ws, reads.queries) : []);
}

export async function linkedActivities(client: Pick<RecordClient, "listObjects">, ws: string, link: ActivityLink) {
  const queries = activityQueries(link);
  return activityPage(await Promise.all(queries.map(({ object, body }) => client.listObjects(ws, object, body))), queries.map((q) => q.object));
}

export async function activityTargetPages(
  client: Pick<RecordClient, "listBatch">, ws: string, groups: [TargetObject, string[]][], titlesOnly = false,
) {
  const wanted = groups.filter(([, ids]) => ids.length);
  if (!wanted.length) return [];
  const queries = wanted.map(([object, ids]): ListBatchItem => {
    const body = { ...(titlesOnly ? { fields: [], skipCount: true } : {}), filter: [{ field: "id", op: "in" as const, value: ids }], limit: ids.length };
    return object === "account" || object === "contact" ? { kind: "register", object, body } : { kind: "projection", object, body };
  });
  const pages = await client.listBatch(ws, queries);
  return pages.map((page, i) => ({ object: wanted[i][0], page }));
}

/** Titles of records by id, from the register (companies, people), the deals list and the leads list. A deleted or unknown id is left out. */
export async function targetNames(client: Pick<RecordClient, "listBatch">, ws: string, ids: readonly string[]): Promise<Map<string, ActivityTarget>> {
  const by: Record<"account" | "contact" | "deal", string[]> = { account: [], contact: [], deal: [] };
  for (const id of new Set(ids)) by[targetObjectOf(id)].push(id);
  const names = new Map<string, ActivityTarget>();
  const read = async (groups: [TargetObject, string[]][]) => {
    for (const { object, page } of await activityTargetPages(client, ws, groups, true)) {
      for (const row of page.rows) names.set(row.id, { object, id: row.id, name: row.title || row.id });
    }
  };
  await read([["account", by.account], ["contact", by.contact], ["deal", by.deal]]);
  // Deals and leads share unprefixed stream ids. Only try leads for ids no deal claimed.
  await read([["lead", by.deal.filter((id) => !names.has(id))]]);
  return names;
}
