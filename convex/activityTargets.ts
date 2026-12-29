/**
 * What an activity is about (CP5a). A note, task, call or meeting is a ledger record; each record it is about is an
 * `activity_target` edge from it (lib/objects/associations.ts), so one activity shows on the timeline of its company,
 * its person and its deal. `log` saves the activity and its edges in one transaction.
 *
 * Activities saved before this have no edges: they name one company and maybe one person in their `accountId` and
 * `contactId` lookups. Those lookups stay the source for them and are read alongside the edges, so nothing is
 * migrated or dropped. A new activity still fills the lookups with its first company, person and deal, which My
 * tasks, the dialer and the record service's lists read, and adds an edge for every target.
 */
import { ConvexError, v, type Infer, type ObjectType } from "convex/values";
import { action, internalMutation, internalQuery, mutation, type ActionCtx, type MutationCtx } from "./_generated/server";
import { accessFor, entitySight, sightJudge } from "./permissions";
import { MEETINGS_JUDGED, visibleIds } from "./lib/scopedRecordClient";
import { meetingKey, type MeetingParties } from "./lib/meetingWords";
import { mergedAwayEntity, mergedAwayMessage } from "./lib/mergedAway";
import { admitRegisterIds } from "./lib/recordReferences";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { requireUser } from "./lib";
import { asListError, linkedMeeting, requireWritable, saveAsCaller } from "./objects";
import { callerClient, requireCaller } from "./records";
import { edgeStore, linkedCompanyEdges } from "./associations";
import { applyEdgeCommand } from "./lib/objects/associations";
import { ACTIVITY_OBJECTS, ACTIVITY_TARGET_OBJECTS, activityReads, linkedActivityPages, targetNames, targetObjectOf, type Activity, type ActivityObject, type LedgerActivity, type ModuleActivityRow, type TargetObject } from "./lib/activities";
import type { ListResponse, ProjectedThrough } from "./lib/objects/listSpec";
import type { ListBatchItem } from "./lib/recordClient";
import { lowestThrough } from "./lib/collections";
import { queueEntry } from "./lib/crmEntryQueue";
import { fieldValue } from "./lib/objects/validators";
import { readModuleActivities } from "./lib/modules/activities";
import { copyPlanned, placeOf } from "./lib/calendar/copies";
import { linkPlanned } from "./lib/calendar/links";
import { createOnce, createdOrProposed } from "./lib/idempotency";
import { fieldLevel, hiddenFields, may, type Access } from "./lib/access";
import { loadOrgObject } from "./lib/objects/orgDefs";
import { isCustomObjectName } from "../modules/kernel/reportLanguage";
import type { AutomationMark } from "./lib/automations";
import { touchesFromLog } from "./lib/plays/model";
import { observationTouch } from "./lib/signals/observationTouches";

type RuleScope = { access: Access; automation: AutomationMark };

const activityObject = v.union(...ACTIVITY_OBJECTS.map((o) => v.literal(o)));
const targetObject = v.union(...ACTIVITY_TARGET_OBJECTS.map((o) => v.literal(o)));
const isStandardTarget = (object: string): object is TargetObject => ACTIVITY_TARGET_OBJECTS.some((kind) => kind === object);

/** The lookup an activity names its company, person or deal in. A lead has none: an activity is about a lead by its edge alone. */
const lookupOf: Partial<Record<TargetObject, "accountId" | "contactId" | "dealId">> = { account: "accountId", contact: "contactId", deal: "dealId" };

/** Make a just-saved activity (its stream id) about these records, as its user. Used by the dialer, which saves its own call. */
export async function attachTargets(ctx: MutationCtx, user: Doc<"users">, activityId: string, toIds: readonly string[]): Promise<void> {
  if (!toIds.length) return;
  const edgeCtx = { orgId: user.orgId, source: { kind: "user" as const, ref: `user:${user._id}` }, actor: { kind: "user" as const, id: user._id }, now: Date.now() };
  const edges = await applyEdgeCommand(edgeStore(ctx), edgeCtx, { op: "target", activityId, toIds });
  if (edges.status === "invalid") throw new ConvexError(edges.message);
}

type Caller = Awaited<ReturnType<typeof requireCaller>>;

const logArgs = {
  object: activityObject,
  values: v.record(v.string(), fieldValue),
  targets: v.array(v.object({ object: v.string(), id: v.string() })),
  /** A create's Idempotency-Key (lib/idempotency.ts). */
  idempotencyKey: v.optional(v.string()),
};

/**
 * Save a note, task, call or meeting about these records, with an edge to
 * each. A role that sees only some companies or people logs about them
 * through logScoped, which admits them first (CP14): here such a target reads
 * as missing for that role.
 */
export const log = mutation({
  args: logArgs,
  handler: (ctx, args) => logAs(ctx, args, new Set()),
});

export const logAdmitted = internalMutation({
  args: { ...logArgs, admitted: v.array(v.string()) },
  handler: (ctx, { admitted, ...args }) => logAs(ctx, args, new Set(admitted)),
});

/** `log` with its companies and people admitted through the caller's scoped client: what the log form, the API and MCP call. */
export const logScoped = action({
  args: logArgs,
  handler: async (ctx, args): Promise<Awaited<ReturnType<typeof logAs>>> => logFor(ctx, await requireCaller(ctx), args),
});

/** logScoped for a caller already resolved. */
export async function logFor(ctx: ActionCtx, caller: Caller, args: ObjectType<typeof logArgs>): Promise<Awaited<ReturnType<typeof logAs>>> {
  const client = callerClient(ctx, caller);
  const of = (object: "account" | "contact") => args.targets.filter((t) => t.object === object).map((t) => t.id);
  const admitted = [
    ...await visibleIds(client, caller.orgId, "account", of("account")), ...await visibleIds(client, caller.orgId, "contact", of("contact")),
    ...await admitRegisterIds(client, caller.orgId, args.values),
  ];
  return ctx.runMutation(internal.activityTargets.logAdmitted, { ...args, admitted });
}

type LogInput = { object: (typeof ACTIVITY_OBJECTS)[number]; values: Record<string, unknown>; targets: Array<{ object: string; id: string }> };

/** The one writer of a logged activity: `log`, `logScoped` and the records' logActivity method (objects.call). */
async function logAs(ctx: MutationCtx, args: LogInput & { idempotencyKey?: string }, admitted: ReadonlySet<string>) {
  return logAsCaller(ctx, await requireUser(ctx), args, admitted);
}

export async function logAsCaller(ctx: MutationCtx, user: Doc<"users">, { idempotencyKey, ...args }: LogInput & { idempotencyKey?: string }, admitted: ReadonlySet<string>, scope?: RuleScope) {
  return createOnce(ctx, { orgId: user.orgId, userId: user._id }, idempotencyKey, { op: "activities.log", ...args }, () => logAsUser(ctx, user, args, admitted, scope), createdOrProposed);
}

/** A call without a time was just made. */
const withDefaults = (access: Access, { object, values }: LogInput): Record<string, unknown> =>
  (object === "call" && fieldLevel(access, object, "callAt") === "editable" ? { callAt: Date.now(), ...values } : values);

async function logAsUser(ctx: MutationCtx, user: Doc<"users">, input: LogInput, admitted: ReadonlySet<string>, scope?: RuleScope) {
  {
    // Every record the activity is about must be one the caller sees; a hidden one reads as missing (CP14).
    const access = scope?.access ?? await accessFor(ctx, user);
    // A rule logs for no one in particular.
    const args = scope?.automation ? input : { ...input, values: withDefaults(access, input) };
    await requireWritable(ctx, user, access, args.object, "create", undefined, args.values);
    const judge = sightJudge(ctx, [access], admitted);
    if (args.targets.some((t) => !isStandardTarget(t.object) && !isCustomObjectName(t.object))) throw new ConvexError("Unsupported activity target");
    for (const t of args.targets.filter((t) => t.id)) {
      if (t.object === "account" || t.object === "contact") {
        if (targetObjectOf(t.id) !== t.object || !judge.record(t.object, t.id)) throw new ConvexError(`${t.object === "account" ? "Company" : "Person"} not found`);
        // Merged a moment ago, still listed: an activity on it would hang off a record no read shows.
        if (await mergedAwayEntity(ctx, user.orgId, t.object, t.id)) throw new ConvexError(mergedAwayMessage(t.id));
        continue;
      }
      // A deal or lead by its stream. An id that names no record is refused here: the edge command writes any id it is given.
      const streamId = ctx.db.normalizeId("canonEntities", t.id);
      const entity = streamId ? await ctx.db.get(streamId) : null;
      if (isCustomObjectName(t.object)) {
        if (entity?.orgId !== user.orgId || entity.entityType !== t.object || !may(access, t.object, "edit")) throw new ConvexError("Record not found or unavailable for editing");
        const def = await loadOrgObject(ctx, user.orgId, t.object);
        const row = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", user.orgId).eq("streamId", entity._id)).unique();
        if (!def || def.archivedAt !== undefined || row?.lifecycle.status !== "active") throw new ConvexError("Record not found");
      } else if (!entity || entity.orgId !== user.orgId || (t.object === "deal" ? "opportunity" : t.object) !== entity.entityType) {
        throw new ConvexError("Record not found");
      }
      if (!(await judge.entity(entity))) throw new ConvexError("Record not found");
    }
    const targets = args.targets.filter((t) => t.id);
    // The first company, person and deal fill the lookups (the last assignment below is the first target).
    const lookups: Record<string, string> = {};
    for (const t of [...targets].reverse()) {
      const lookup = isStandardTarget(t.object) && lookupOf[t.object];
      // One the role can't set stays empty; the edge says what the activity is about.
      if (lookup && fieldLevel(access, args.object, lookup) === "editable") lookups[lookup] = t.id;
    }
    // An activity is its author's unless they say otherwise, also for a role that can't pick an owner: it would be nobody's, and out of their own sight.
    const owned = scope?.automation ? {} : { ownerId: user._id };
    const { startAt, outcome } = args.values;
    // Planned, as meetingState has it: a role that can't set the outcome plans one too.
    const planned = args.object === "meeting" && typeof startAt === "number" && (outcome === "scheduled" || (!outcome && startAt > Date.now()));
    const byThem = planned && !scope?.automation && startAt > Date.now();
    const place = byThem && args.values.location === undefined && fieldLevel(access, "meeting", "location") === "editable" ? await placeOf(ctx, user) : "";
    const result = await saveAsCaller(ctx, user, args.object, { op: "create", values: { ...owned, ...(place ? { location: place } : {}), ...args.values, ...lookups } }, { references: admitted, access, automation: scope?.automation });
    if (result.status === "applied" || result.status === "proposed") await attachTargets(ctx, user, result.streamId, targets.map((t) => t.id));
    if (result.status === "applied" && !scope?.automation) await queueEntry(ctx, user, args.object, result.streamId, args.values);
    const people = targets.filter((t) => t.object === "contact").map((t) => t.id);
    if (planned && result.status === "applied") {
      await linkPlanned(ctx, user.orgId, user._id, result.streamId, startAt, people);
      if (byThem) await copyPlanned(ctx, user.orgId, result.streamId);
    }
    return result;
  }
}

const EDGES_PER_TARGET_READ = 30;
const ACTIVITY_TARGETS_READ = 8;
/** People and deals of a company whose activities its timeline also shows. */
const RELATED_MAX = 25;
/** Activities one timeline reads from edges, and in all. */
const EDGE_ACTIVITIES_MAX = 100;
const ACTIVITIES_MAX = 150;
/** What an activity's id can look like. `entry` comes from the page's address: any other text names no activity, and reading it would fail the whole timeline. */
const ENTRY_ID = /^[a-z0-9][\w:.-]{0,511}$/i;

/** Activity ids with an edge to any of `toIds`, newest edge first, at most `limit`. */
export const aboutRecords = internalQuery({
  args: { orgId: v.id("organizations"), toIds: v.array(v.string()), limit: v.number() },
  handler: async (ctx, args): Promise<string[]> => {
    const perTarget = await Promise.all(args.toIds.map((toId) => ctx.db.query("associations")
      // The index ends in _creationTime, so descending is newest edge first.
      .withIndex("by_orgId_association_toId", (q) => q.eq("orgId", args.orgId).eq("association", "activity_target").eq("toId", toId))
      .order("desc").take(EDGES_PER_TARGET_READ)));
    const edges = perTarget.flat().filter((e) => e.active).sort((a, b) => b.createdAt - a.createdAt);
    return [...new Set(edges.map((e) => e.fromId))].slice(0, args.limit);
  },
});

/**
 * Every active activity edge to any of `toIds` (a module's activities read, convex/lib/modules/recordReads.ts), or a
 * refusal past `limit`: the read never computes on part of them.
 */
export const edgesTo = internalQuery({
  args: { orgId: v.id("organizations"), toIds: v.array(v.string()), limit: v.number() },
  handler: async (ctx, args): Promise<Array<{ fromId: string; toId: string }>> => {
    const out: Array<{ fromId: string; toId: string }> = [];
    for (const toId of args.toIds) {
      const edges = await ctx.db.query("associations")
        .withIndex("by_orgId_association_toId", (q) => q.eq("orgId", args.orgId).eq("association", "activity_target").eq("toId", toId))
        .take(args.limit + 1);
      for (const e of edges) if (e.active) out.push({ fromId: e.fromId, toId });
      if (edges.length > args.limit || out.length > args.limit) throw new ConvexError(`The records asked about have more than ${args.limit} activities; narrow the read or raise its limit.`);
    }
    return out;
  },
});

/** The deal each ledger stream projects to, by stream id: an activity's `dealId` lookup as a module reads it. */
export const dealsOfStreams = internalQuery({
  args: { orgId: v.id("organizations"), streamIds: v.array(v.string()) },
  handler: async (ctx, args): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const raw of args.streamIds) {
      const id = ctx.db.normalizeId("canonEntities", raw);
      const e = id ? await ctx.db.get(id) : null;
      if (e && e.orgId === args.orgId && e.projectionTable === "deals") out[raw] = e.projectionId;
    }
    return out;
  },
});

/** Each activity's active targets. */
export const targetsOf = internalQuery({
  args: { orgId: v.id("organizations"), activityIds: v.array(v.string()) },
  handler: async (ctx, args): Promise<Record<string, string[]>> => {
    const rows = await Promise.all(args.activityIds.map((fromId) => ctx.db.query("associations")
      .withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", args.orgId).eq("association", "activity_target").eq("fromId", fromId))
      .take(ACTIVITY_TARGETS_READ)));
    return Object.fromEntries(args.activityIds.map((id, i) => [id, rows[i].filter((e) => e.active).map((e) => e.toId)]));
  },
});

/**
 * Whom each meeting is with and what it is about, by its own links and its edges, for the caller's record client to
 * judge (lib/meetingWords.ts): the companies and people only the record service can, and whether every one of
 * `accesses` sees the rest. One that can't be read here, or names a record that isn't there, has something unseen.
 */
export const partiesOfMeetings = internalQuery({
  // Access objects as lib/access.ts accessOf builds them; internal callers only.
  args: { orgId: v.id("organizations"), accesses: v.array(v.any()), ids: v.array(v.string()) },
  handler: async (ctx, { orgId, accesses, ids }): Promise<MeetingParties[]> => {
    if (ids.length > MEETINGS_JUDGED) throw new ConvexError(`Judge at most ${MEETINGS_JUDGED} meetings at a time`);
    const defs = new Map(), judged = new Map<string, Promise<boolean>>();
    /** A deal, a lead or one of the workspace's own objects, by its stream. */
    const sees = async (raw: string) => {
      const id = ctx.db.normalizeId("canonEntities", raw), entity = id && await ctx.db.get(id);
      if (!entity || entity.orgId !== orgId) return false;
      const sight = await entitySight(ctx, accesses as Access[], entity);
      return "seen" in sight && sight.seen;
    };
    return Promise.all(ids.map(async (id): Promise<MeetingParties> => {
      const meeting = await linkedMeeting(ctx, orgId, id, defs);
      if (!meeting) return { id, key: "", accounts: [], contacts: [], unseen: true, says: { title: "", values: {} } };
      const { links, says } = meeting;
      const of = (object: string) => links.filter((to) => targetObjectOf(to) === object);
      const seen = await Promise.all(of("deal").map((to) => { const known = judged.get(to) ?? sees(to); judged.set(to, known); return known; }));
      return { id, key: meetingKey(id, links), unseen: seen.includes(false), accounts: of("account"), contacts: of("contact"), says };
    }));
  },
});

const nullableString = v.union(v.string(), v.null());
const activityCommon = {
  id: v.string(), at: v.number(), ownerId: nullableString,
  targets: v.optional(v.array(v.object({ object: targetObject, id: v.string(), name: v.string() }))),
};
const activity = v.union(
  v.object({ ...activityCommon, kind: v.literal("note"), body: v.string() }),
  v.object({ ...activityCommon, kind: v.literal("task"), subject: v.string(), dueDate: nullableString, status: nullableString, version: v.optional(v.number()) }),
  v.object({ ...activityCommon, kind: v.literal("call"), subject: nullableString, outcome: nullableString, notes: v.optional(v.string()) }),
  v.object({ ...activityCommon, kind: v.literal("meeting"), title: v.string(), startAt: v.number(), outcome: v.optional(v.string()), version: v.optional(v.number()) }),
  v.object({ ...activityCommon, kind: v.literal("module"), activityKind: v.string(), subject: v.string(), status: nullableString, dueDate: nullableString, date: v.optional(v.string()),
    source: v.object({ moduleId: v.string(), collection: v.string(), key: v.string(), href: v.string() }) }),
);

const message = v.union(v.null(), v.object({ at: v.number(), channel: v.string(), direction: v.string(), what: v.string() }));
type Timeline = {
  activities: Activity[]; projectedThrough: ProjectedThrough; moduleActivityUnavailable?: boolean;
  /** Of a person only: the latest email, LinkedIn message or text with them, null for none. Messages are not activities, and a reader who sees none would take them for a stranger. */
  lastMessage?: Infer<typeof message>;
};

async function lastMessageWith(ctx: ActionCtx, orgId: Id<"organizations">, contactId: string): Promise<Infer<typeof message>> {
  const log = await ctx.runQuery(internal.observations.forPeople, { orgId, contactIds: [contactId], since: null, until: null });
  // A bounce or an auto-reply is no answer of theirs.
  const last = touchesFromLog(contactId, log.filter(({ body }) => observationTouch(body)).map(({ at, body }) => ({ observedAt: at, body }))).sort((a, b) => b.at - a.at)[0];
  return last ? { at: last.at, channel: last.channel, direction: last.direction, what: last.summary } : null;
}

/**
 * The activities on a company, person or deal, newest first: those with an edge to it, and those naming it in an
 * `accountId`, `contactId` or `dealId` lookup. A company's also include its people's and its deals' (at most
 * RELATED_MAX of each). Each lists the records it is about, so a page can say which one it was on. `entry` is an
 * activity search found: when it is about any of those records it is read too, however old it is.
 */
export const forRecord = action({
  args: { object: v.string(), id: v.string(), entry: v.optional(v.string()) },
  returns: v.object({ activities: v.array(activity), lastMessage: v.optional(message), projectedThrough: v.record(v.string(), v.number()), moduleActivityUnavailable: v.optional(v.boolean()) }),
  handler: async (ctx, args): Promise<Timeline> =>
    activitiesForRecord(ctx, await requireCaller(ctx, { read: true }), args.object, args.id, args.entry),
});

/** forRecord's read, for a caller already resolved (a deal's play reads its deal's calls and meetings). */
export async function activitiesForRecord(
  ctx: ActionCtx, caller: Caller, object: string, id: string, entry?: string,
): Promise<Timeline> {
  // Every activity, person and deal read as the caller sees them (CP14).
  const client = callerClient(ctx, caller);
  const orgId = caller.orgId as Id<"organizations">;
  const standard = isStandardTarget(object);
  const empty = { activities: [], projectedThrough: {} };
  if ((!standard && !isCustomObjectName(object)) || !may(caller.access, object, "read")) return empty;
  /** Live, then in the recycle bin: a deleted record keeps its timeline. Only whether the caller sees it is read. */
  const target = [false, true].map((deleted): ListBatchItem => {
    const body = { fields: [], skipCount: true, filter: [{ field: "id", op: "eq" as const, value: id }], limit: 1, deleted };
    return object === "account" || object === "contact" ? { kind: "register", object, body } : { kind: "projection", object, body };
  });
  const seen = (pages: readonly ListResponse[]) => pages.slice(0, target.length).some((p) => p.rows.length > 0);
  const lookupReads = (on: Record<TargetObject, string[]>) => activityReads((Object.keys(on) as TargetObject[]).flatMap((o) => {
    const field = lookupOf[o];
    return field && on[o].length ? [{ field, id: on[o] }] : [];
  }), (kind, field) => hiddenFields(caller.access, kind).includes(field));
  // An edge repeats its activity's lookup, so a lookup hidden from the caller hides the edge too.
  const linkHidden = (kind: ActivityObject, to: string) => { const field = isStandardTarget(to) && lookupOf[to]; return Boolean(field) && hiddenFields(caller.access, kind).includes(field as string); };
  const anyLinkHidden = (kind: ActivityObject) => ACTIVITY_TARGET_OBJECTS.some((to) => linkHidden(kind, to));
  const aboutAny = (toIds: string[]) => ctx.runQuery(internal.activityTargets.aboutRecords, { orgId, toIds, limit: EDGE_ACTIVITIES_MAX });
  const moduleRows = async (on: Record<TargetObject, string[]>): Promise<ModuleActivityRow[] | "over limit"> => {
    const targets = (Object.keys(on) as TargetObject[]).flatMap((o) => on[o].map((id) => ({ object: o, id })));
    if (!targets.length) return [];
    try {
      return await readModuleActivities(ctx, client, caller.orgId, { targets, since: null, limit: 1000 });
    } catch (error) {
      if (error instanceof ConvexError && typeof error.data === "object" && error.data !== null && "kind" in error.data && error.data.kind === "module_activity_limit") return "over limit";
      throw error;
    }
  };
  // Read beside the ledger's. A failure there says nothing about the ledger, so it leaves null, to be read again alone.
  const modulesBeside = (on: Record<TargetObject, string[]>) => moduleRows(on).catch(() => null);

  /** The people an edge links to the company, those the caller sees. */
  const linkedPeople = async () => {
    const { active } = await linkedCompanyEdges(ctx, client, orgId, "to", id);
    const people = await visibleIds(client, caller.orgId, "contact", active.map((e) => e.fromId));
    return active.flatMap((e) => (people.has(e.fromId) ? [e.fromId] : []));
  };

  /** The record's own activities, and for a company its people's and deals'. Null when the caller does not see the record. */
  const linked = async () => {
    const on: Record<TargetObject, string[]> = { account: [], contact: [], deal: [], lead: [] };
    if (standard) on[object].push(id);
    if (object !== "account") {
      // What this record's timeline reads is known from its id, so it goes with the check that the caller sees it.
      const reads = lookupReads(on);
      const [pages, edgeIds, modules] = await Promise.all([client.listBatch(caller.orgId, [...target, ...reads.queries]), aboutAny([id]), modulesBeside(on)]);
      return seen(pages) ? { on, byLookup: reads.pagesOf(pages.slice(target.length)), edgeIds, modules } : null;
    }
    // A company's timeline is also its people's and deals', whose ids have to be read first. A list may not filter by a field hidden from the caller.
    const dealsHere: ListBatchItem[] = hiddenFields(caller.access, "deal").includes("companyId") ? []
      : [{ kind: "projection", object: "deal", body: { fields: [], skipCount: true, filter: [{ field: "companyId", op: "eq", value: id }], limit: RELATED_MAX } }];
    const [pages, primary, others] = await Promise.all([
      client.listBatch(caller.orgId, [...target, ...dealsHere]),
      // The register's list has no filter by company.
      client.listContacts(caller.orgId, { filter: { accountId: id }, limit: RELATED_MAX }),
      linkedPeople(),
    ]);
    if (!seen(pages)) return null;
    // Someone at this company first is often linked to it too: counted once, or they take another's place.
    on.contact.push(...[...new Set([...primary.rows.map((c) => c.id), ...others])].slice(0, RELATED_MAX));
    on.deal.push(...pages.slice(target.length).flatMap((p) => p.rows.map((r) => r.id)));
    const reads = lookupReads(on);
    const [found, edgeIds, modules] = await Promise.all([client.listBatch(caller.orgId, reads.queries), aboutAny(Object.values(on).flat()), modulesBeside(on)]);
    return { on, byLookup: reads.pagesOf(found), edgeIds, modules };
  };
  /** The newest, and the entry asked for whatever its age. */
  const cut = <T extends Activity>(all: T[]) => all.sort((a, b) => b.at - a.at).filter((a, i) => i < ACTIVITIES_MAX || a.id === entry);
  const newest = (pages: readonly { activities: LedgerActivity[] }[]) => cut([...new Map(pages.flatMap((p) => p.activities).map((a) => [a.id, a])).values()]);
  const read = async () => {
    const own = await linked();
    if (!own) return null;
    const known = new Set(own.byLookup.flatMap((l) => l.activities.map((a) => a.id)));
    const edgeOnly = own.edgeIds.filter((id) => !known.has(id));
    // Read by itself even when an edge names it: the edges' page holds only the newest of each kind.
    const asked = entry !== undefined && ENTRY_ID.test(entry) && !known.has(entry) ? [entry] : [];
    const [byEdge, edges] = await Promise.all([
      linkedActivityPages(client, caller.orgId, [{ field: "id", id: edgeOnly }, { field: "id", id: asked }]),
      ctx.runQuery(internal.activityTargets.targetsOf, { orgId, activityIds: [...newest(own.byLookup).map((a) => a.id), ...edgeOnly, ...asked] }),
    ]);
    const lookups = Object.assign({}, ...[...own.byLookup, ...byEdge].map((p) => p.lookups)) as Record<string, string[]>;
    // An entry asked for that is about none of the timeline's records is not on it, nor is one whose link to them the caller may not read.
    const here = new Map([[id, object], ...Object.entries(own.on).flatMap(([o, ids]) => ids.map((to) => [to, o] as const))]);
    const pages = [...own.byLookup, ...byEdge.map((p) => ({ ...p, activities: p.activities.filter((a) => ((!asked.includes(a.id) || edgeOnly.includes(a.id)) && !anyLinkHidden(a.kind))
      || [...(edges[a.id] ?? []), ...(lookups[a.id] ?? [])].some((to) => here.has(to) && !linkHidden(a.kind, here.get(to)!))) }))];
    const activities = newest(pages);
    const aboutIds = activities.map((a) => [...new Set([...(edges[a.id] ?? []), ...(lookups[a.id] ?? [])])]);
    const names = await targetNames(client, caller.orgId, aboutIds.flat());
    return {
      activities: activities.map((a, i) => ({ ...a, targets: aboutIds[i].flatMap((id) => { const to = names.get(id); return to && !linkHidden(a.kind, to.object) ? [to] : []; }) })),
      on: own.on,
      modules: own.modules,
      projectedThrough: lowestThrough(pages.map((p) => p.projectedThrough).filter((p) => Object.keys(p).length > 0)),
    };
  };
  const lastMessage = object === "contact" ? lastMessageWith(ctx, orgId, id) : undefined;
  // It is waited for only once the caller is known to see the person.
  lastMessage?.catch(() => undefined);
  let ledger: Awaited<ReturnType<typeof read>>;
  try {
    ledger = await asListError(read);
  } catch {
    // The batch fails whole, so ask about the record alone first: one the caller does not see still reads as empty.
    if (!seen(await client.listBatch(caller.orgId, target))) return empty;
    // A deploy that adds lookup columns is caught up by the projector's next run, which an idle org never triggers;
    // a waiting nudge runs it, then read again.
    const heads = await ctx.runQuery(internal.objects.callerShardHeads, {});
    await client.nudgeProjector(caller.orgId, heads, process.env.CONVEX_SITE_URL, { wait: true });
    ledger = await asListError(read);
  }
  if (!ledger) return empty;
  const modules = ledger.modules ?? await moduleRows(ledger.on);
  const moduleActivityUnavailable = modules === "over limit";
  return { ...(moduleActivityUnavailable ? { moduleActivityUnavailable: true } : {}), ...(lastMessage ? { lastMessage: await lastMessage } : {}), activities: cut<Activity>([...ledger.activities, ...(modules === "over limit" ? [] : modules).map((r) => r.activity)]), projectedThrough: ledger.projectedThrough };
}
