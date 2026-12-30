import type { Id } from "../../_generated/dataModel";
import type { ActionCtx, QueryCtx } from "../../_generated/server";
import { canSee } from "../../audiences";
import { getCurrentUser } from "../../lib";
import { loadDef } from "../../objects";
import { accessFor, dealVisible } from "../../permissions";
import { callerClient, type ActionCaller } from "../../records";
import { mapLimit } from "../../../engine/src/connectors/hubspotPacing";
import { hiddenFields, isRestricted, scopeFor } from "../access";
import { readBounded } from "../boundedRead";
import { mayReadText } from "../conversations/intake";
import { listColumns, listViewDef, OPS_OF } from "../objects/listSpec";
import { ACTIVITY_TYPES, activityReportDef } from "../objects/reportSpec";
import { resolveInterface } from "./interfaceChoices";
import { installedModule, isEnabled } from "./packages";
import { callReader } from "./transcripts";
import { memberFieldsOf } from "./canonReads";
import { RECORD_SOURCES, type DataCoverage, type DataSource } from "./readiness";
import type { ModuleManifest } from "../../../modules/kernel/manifest";

type RecordSource = keyof typeof RECORD_SOURCES;
type RecordField = { field: string; apiName: string; label: string };
export type WorkspaceReadiness = {
  data: Partial<Record<DataSource, DataCoverage>>;
  fields: Partial<Record<RecordSource, RecordField[]>>;
  enabled: string[];
  received: string[];
};

const SAMPLE = 32;
const SAMPLE_BYTES = 1024 * 1024;

function sampleCoverage(rows: readonly Record<string, unknown>[], labels: Record<string, string>): DataCoverage {
  return {
    count: rows.length,
    fields: Object.fromEntries(Object.entries(labels).map(([field, label]) => {
      const filled = rows.filter((row) => {
        const value = row[field];
        return value !== null && value !== undefined && value !== "" && (!Array.isArray(value) || value.length > 0);
      }).length;
      return [field, { label, filled: rows.length ? filled / rows.length : 0 }];
    })),
  };
}

export async function workspaceReadiness(ctx: QueryCtx, orgId: Id<"organizations">, manifests: readonly ModuleManifest[]): Promise<WorkspaceReadiness | null> {
  const user = await getCurrentUser(ctx);
  if (!user || user.orgId !== orgId) return null;
  const access = await accessFor(ctx, user);
  const requested = manifests.map((m) => m.reads ?? {});
  const has = (source: DataSource) => requested.some((reads) => reads[source] !== undefined);
  const fields: WorkspaceReadiness["fields"] = {};
  const data: WorkspaceReadiness["data"] = {};
  const needed = [...new Set(manifests.flatMap((m) => m.needs ?? []))];
  const dependencies = [...new Set(manifests.flatMap((m) => Object.keys(m.uses ?? {})))];
  const feeds = [...new Set(manifests.flatMap((m) => Object.values(m.feeds ?? {}).map((spec) => spec.feed)))];

  const [enabled, received] = await Promise.all([
    Promise.all([
      ...dependencies.map(async (id) => await installedModule(ctx, orgId, id) && await isEnabled(ctx, orgId, id) ? [id] : []),
      ...needed.map(async (name) => "missing" in await resolveInterface(ctx, orgId, name) ? [] : [name]),
    ]),
    Promise.all(feeds.map(async (feed) => {
      const item = await ctx.db.query("feedItems").withIndex("by_orgId_and_feed_and_updatedAt", (q) => q.eq("orgId", orgId).eq("feed", feed)).first();
      return item ? [feed] : [];
    })),
    ...(Object.keys(RECORD_SOURCES) as RecordSource[]).map(async (source) => {
      if (!has(source) && !(has("match") && (source === "companies" || source === "people"))) return;
      const { object, aliases } = RECORD_SOURCES[source];
      if (source === "activities") {
        try {
          scopeFor(access, object);
        } catch {
          // The combined report refuses roles with different scopes across activity types: leave the row out rather
          // than claim there are none.
          return;
        }
      }
      const def = source === "activities" ? activityReportDef() : listViewDef(object, await loadDef(ctx, orgId, object));
      const columns = listColumns(def);
      const hidden = new Set(hiddenFields(access, object));
      if (source === "activities" && ACTIVITY_TYPES.some((type) => hiddenFields(access, type).includes("ownerId"))) hidden.add("ownerId");
      const granted = new Set(requested.flatMap((r) => r[source] ?? []));
      fields[source] = [...granted].flatMap((field) => {
        if (field === "id" || field === "createdAt") return [];
        const apiName = (aliases as Record<string, string>)[field] ?? field;
        const column = columns.get(apiName);
        if (!column || !OPS_OF[column.kind].includes("notEmpty") || hidden.has(apiName)) return [];
        return [{ field, apiName, label: def.byApiName.get(apiName)?.label ?? field }];
      });
    }),
    has("users") && (async () => {
      const labels = { name: "Name", email: "Email", role: "Role", managerId: "Manager", startDate: "Start date", endDate: "End date", title: "Job title", department: "Department", isActive: "Active status" };
      const [home, memberships] = await Promise.all([
        ctx.db.query("users").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(SAMPLE),
        ctx.db.query("orgMemberships").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(SAMPLE),
      ]);
      const members = new Map(home.map((m) => [m._id, m]));
      await Promise.all(memberships.map(async (membership) => {
        const member = members.get(membership.userId) ?? await ctx.db.get(membership.userId);
        if (member) members.set(member._id, { ...member, role: membership.role, isActive: membership.isActive });
      }));
      data.users = sampleCoverage([...members.values()].filter((m) => !m.isHidden).map((m) => memberFieldsOf(m, Object.keys(labels))), labels);
    })(),
    has("teams") && (async () => {
      const teams = await ctx.db.query("teamGroups").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(SAMPLE);
      data.teams = sampleCoverage(teams, { name: "Name", managerId: "Manager", memberIds: "Members" });
    })(),
    has("targets") && (async () => {
      const plan = await ctx.db.query("targetPlans").withIndex("by_orgId_and_year", (q) => q.eq("orgId", orgId)).first();
      data.targets = { count: Number(Boolean(plan)) };
    })(),
    has("calls") && (async () => {
      const calls = await readBounded(ctx.db.query("callRecordings").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).order("desc"), SAMPLE, SAMPLE_BYTES);
      const reader = callReader(ctx, orgId, access);
      const visible = await Promise.all(calls.map(reader.visible));
      data.calls = { count: visible.filter(Boolean).length };
    })(),
    has("conversations") && (async () => {
      const rows = await ctx.db.query("conversations").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).order("desc").take(SAMPLE);
      data.conversations = { count: rows.filter((r) => mayReadText(access, r.ownerUserId)).length };
    })(),
    has("stageHistory") && (async () => {
      const rows = hiddenFields(access, "deal").includes("stage") ? [] : await readBounded(ctx.db.query("ledgerEntries")
        .withIndex("by_orgId_object_observedAt", (q) => q.eq("orgId", orgId).eq("object", "deal")).order("desc"), SAMPLE, SAMPLE_BYTES);
      const deals = await Promise.all([...new Set(rows.map((r) => r.streamId))].map(async (streamId) => {
        const entity = await ctx.db.get(streamId);
        const id = entity?.projectionTable === "deals" ? ctx.db.normalizeId("deals", entity.projectionId) : null;
        const deal = id && await ctx.db.get(id);
        return deal && deal.orgId === orgId && deal.archivedAt === undefined && deal.stage && dealVisible(access, deal);
      }));
      data.stageHistory = { count: deals.filter(Boolean).length };
    })(),
    // A restricted role can't be shown these sources' counts, so their rows are left out rather than read as empty.
    has("dealState") && !isRestricted(access) && (async () => {
      const plays = await readBounded(ctx.db.query("dealPlays")
        .withIndex("by_orgId_and_streamId", (q) => q.eq("orgId", orgId)), SAMPLE, SAMPLE_BYTES);
      const deals = await Promise.all(plays.filter((p) => p.state).map((p) => ctx.db.get(p.dealId)));
      data.dealState = { count: deals.filter((d) => d && d.orgId === orgId && d.archivedAt === undefined && dealVisible(access, d)).length };
    })(),
    has("audiences") && (async () => {
      const rows = await ctx.db.query("audiences").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(SAMPLE);
      data.audiences = { count: rows.filter((a) => canSee({ ...user, _id: access.userId as Id<"users">, role: access.role }, a, access)).length };
    })(),
    has("observations") && !isRestricted(access) && (async () => {
      const row = await ctx.db.query("observations")
        .withIndex("by_orgId_subjectContactId_observedAt", (q) => q.eq("orgId", orgId).gt("subject.contactId", undefined)).first();
      data.observations = { count: Number(Boolean(row)) };
    })(),
  ]);
  return { data, fields, enabled: enabled.flat(), received: received.flat() };
}

/**
 * Each record source's total and how full each granted field is, by the caller's scoped aggregate. A count that fails
 * or runs past the deadline is unknown: that source, or that field, is left out and the rest still score, so one slow
 * or refusing object never blanks every tile.
 */
export async function countRecordReadiness(ctx: ActionCtx, caller: ActionCaller, fields: WorkspaceReadiness["fields"]): Promise<WorkspaceReadiness["data"]> {
  const client = callerClient(ctx, caller);
  const sources = Object.entries(fields) as [RecordSource, RecordField[]][];
  const deadline = Date.now() + 20_000;
  const count = async (source: RecordSource, field?: string): Promise<number | null> => {
    if (Date.now() >= deadline) return null;
    try {
      const result = await client.aggregate(caller.orgId, RECORD_SOURCES[source].object, {
        filter: field ? [{ field, op: "notEmpty" }] : [],
        measures: [{ fn: "count" }],
      });
      return result.total[0] ?? 0;
    } catch {
      return null;
    }
  };
  const totals = await mapLimit(sources, 4, ([source]) => count(source));
  const requests = sources.flatMap(([source, definitions], index) => totals[index]
    ? [...new Set(definitions.map((f) => f.apiName))].map((field) => ({ source, field }))
    : []);
  const filled = new Map(await mapLimit(requests, 4, async ({ source, field }) => [`${source}:${field}`, await count(source, field)] as const));
  return Object.fromEntries(sources.flatMap(([source, definitions], index) => {
    const total = totals[index];
    if (total === null) return [];
    return [[source, {
      count: total,
      fields: Object.fromEntries(definitions.flatMap(({ field, apiName, label }) => {
        const n = filled.get(`${source}:${apiName}`);
        return n === null || (total && n === undefined) ? [] : [[field, { label, filled: total ? Math.min(1, (n ?? 0) / total) : 0 }]];
      })),
    }]];
  }));
}
