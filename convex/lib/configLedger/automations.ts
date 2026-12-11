import { v } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx, MutationCtx } from "../../_generated/server";
import type { RuleDoc } from "../../../modules/kernel/automation";
import { versionState, type Entry } from "./core";
import { decisionOf, draftOf, entryOf, headOf, importHistory, write, type Actor, type Stream } from "./writer";
export const versionId = v.union(v.id("automationVersions"), v.id("configEntries"));
export type VersionId = Id<"automationVersions"> | Id<"configEntries">;
export type Version = Omit<Doc<"automationVersions">, "_id"> & { _id: VersionId; via: "app" | { agent: string }; stream: Stream };
export const streamFor = (key: string): Stream => ({ kind: "automation_rule", key });
export async function ruleFor(ctx: QueryCtx, orgId: Id<"organizations">, stream: Stream) {
  const bound = await ctx.db.query("automationRules").withIndex("by_orgId_and_configStream", q => q.eq("orgId", orgId).eq("configStream", stream.key)).unique();
  if (bound) return bound;
  const id = ctx.db.normalizeId("automationRules", stream.key);
  const rule = id ? await ctx.db.get(id) : null;
  return rule?.orgId === orgId ? rule : null;
}
export function legacyView(row: Doc<"automationVersions">, rule: Doc<"automationRules"> | null): Version {
  return { ...row, ...(row.status !== "proposed" ? { decidedBy: row.decidedBy ?? row.author.userId, decidedAt: row.decidedAt ?? row.createdAt } : {}), parent: row.parent || null,
    status: row.status === "proposed" && row.ruleId && (row.parent || null) !== (rule?.version || null) ? "superseded" : row.status,
    via: row.author.agent ? { agent: row.author.agent } : "app", stream: streamFor(rule?.configStream ?? row.ruleId ?? row._id) };
}
export async function read(ctx: QueryCtx, id: VersionId): Promise<Version | null> {
  const legacyId = ctx.db.normalizeId("automationVersions", id);
  if (legacyId) {
    const row = await ctx.db.get(legacyId);
    if (!row) return null;
    const rule = row.ruleId ? await ctx.db.get(row.ruleId) : null;
    const stream = streamFor(rule?.configStream ?? row.ruleId ?? row._id);
    if (!await headOf(ctx, row.orgId, stream)) return legacyView(row, rule);
    const entry = await entryOf(ctx, row.orgId, stream, row.version);
    return entry ? read(ctx, entry._id) : null;
  }
  const entryId = ctx.db.normalizeId("configEntries", id);
  const entry = entryId ? await ctx.db.get(entryId) : null;
  if (!entry || entry.stream.kind !== "automation_rule" || !("doc" in entry.body) || entry.version === undefined || !entry.actor.person) return null;
  const head = await headOf(ctx, entry.orgId, entry.stream);
  if (!head) return null;
  const [rule, decision, draft, replay] = await Promise.all([
    ruleFor(ctx, entry.orgId, entry.stream), decisionOf(ctx, entry.orgId, entry.stream, entry.version),
    draftOf(ctx, entry.orgId, entry.stream, entry.version), ctx.db.query("automationConfigReplays").withIndex("by_entryId", q => q.eq("entryId", entry._id)).unique(),
  ]);
  const ruleId = rule?._id ?? ctx.db.normalizeId("automationRules", entry.stream.key);
  const via = typeof entry.actor.via === "object" && "agent" in entry.actor.via ? entry.actor.via : "app";
  return { _id: entry._id, _creationTime: entry._creationTime, orgId: entry.orgId, ...(ruleId ? { ruleId } : {}), version: entry.version,
    parent: entry.parent, spec: entry.body.doc as RuleDoc, note: entry.note ?? "", author: { userId: entry.actor.person, ...(via !== "app" ? { agent: via.agent } : {}) }, via, stream: entry.stream,
    ...versionState(head, entry, decision ?? (entry.restoredFrom !== undefined || ("doc" in entry.body && entry.body.live) ? entry : null), !!draft), decidedBy: decision?.actor.person ?? (entry.restoredFrom !== undefined || ("doc" in entry.body && entry.body.live) ? entry.actor.person : undefined), ...(replay ? { replay: replay.replay } : {}), createdAt: entry.createdAt };
}
export async function initialize(ctx: MutationCtx, orgId: Id<"organizations">, stream: Stream, rule: Doc<"automationRules"> | null, deletedRuleId?: Id<"automationRules">) {
  if (rule && rule.orgId !== orgId) throw new Error("Stream belongs to another workspace");
  if (await headOf(ctx, orgId, stream)) return;
  const legacyId = ctx.db.normalizeId("automationVersions", stream.key);
  const orphan = !rule && legacyId ? await ctx.db.get(legacyId) : null;
  const ruleId = rule?._id ?? deletedRuleId;
  const legacy = ruleId ? await ctx.db.query("automationVersions").withIndex("by_ruleId_and_version", q => q.eq("ruleId", ruleId)).collect()
    : orphan ? [orphan] : [];
  if (legacy.some(r => r.orgId !== orgId)) throw new Error("Stream belongs to another workspace");
  const entries: Array<Entry<unknown> & { actor: Actor }> = [];
  let live: number | null = null;
  let latest = 0;
  for (const row of legacy) {
    if (row.version !== latest + 1) throw new Error("Legacy document versions must be gap-free; migration wrote nothing");
    latest = row.version;
    entries.push({ seq: entries.length + 1, version: row.version, parent: row.parent || null, body: { doc: row.spec }, actor: { person: row.author.userId, via: row.author.agent ? { agent: row.author.agent } : "app" }, note: row.note, createdAt: row.createdAt });
    if (row.status !== "proposed") {
      const publish = row.status !== "rejected";
      entries.push({ seq: entries.length + 1, parent: live, body: publish ? { publish: row.version } : { discard: row.version, ...(row.reason ? { reason: row.reason } : {}) }, decisionFor: row.version,
        actor: { person: row.decidedBy ?? row.author.userId, via: "app" }, createdAt: row.decidedAt ?? row.createdAt });
      if (publish) live = row.version;
    }
  }
  await importHistory(ctx, orgId, stream, entries, { seq: entries.length, latest, live });
  if (rule && !rule.configStream) await ctx.db.patch(rule._id, { configStream: stream.key });
  for (const row of legacy) if (row.replay) {
    const entry = (await entryOf(ctx, orgId, stream, row.version))!;
    await ctx.db.insert("automationConfigReplays", { orgId, entryId: entry._id, replay: row.replay });
  }
}
export async function migrate(ctx: MutationCtx, row: Doc<"automationVersions">) {
  const rule = row.ruleId ? await ctx.db.get(row.ruleId) : null;
  const stream = streamFor(rule?.configStream ?? row.ruleId ?? row._id);
  if (!rule && row.ruleId && !await headOf(ctx, row.orgId, stream)) {
    // Deleted rules still have a complete history; they have no runtime projection to revive.
    await initialize(ctx, row.orgId, stream, null, row.ruleId);
    const head = (await headOf(ctx, row.orgId, stream))!;
    await write(ctx, row.orgId, stream, { kind: "remove", parent: head.live }, { person: null, via: "system" });
  } else await initialize(ctx, row.orgId, stream, rule);
  return (await entryOf(ctx, row.orgId, stream, row.version))!._id;
}
export async function saveReplay(ctx: MutationCtx, row: Version, replay: Doc<"automationVersions">["replay"]) {
  if (!replay) return;
  const legacy = ctx.db.normalizeId("automationVersions", row._id);
  const entryId = legacy ? await migrate(ctx, (await ctx.db.get(legacy))!) : row._id as Id<"configEntries">;
  const existing = await ctx.db.query("automationConfigReplays").withIndex("by_entryId", q => q.eq("entryId", entryId)).unique();
  if (existing) await ctx.db.patch(existing._id, { replay });
  else await ctx.db.insert("automationConfigReplays", { orgId: row.orgId, entryId, replay });
}
export async function rows(ctx: QueryCtx, orgId: Id<"organizations">, opts: { ruleId?: Id<"automationRules">; status?: Doc<"automationVersions">["status"]; limit: number }): Promise<Version[]> {
  if (opts.ruleId) {
    const rule = await ctx.db.get(opts.ruleId);
    if (!rule || rule.orgId !== orgId) return [];
    const stream = streamFor(rule.configStream ?? rule._id);
    if (await headOf(ctx, orgId, stream)) {
      const entries = await ctx.db.query("configEntries").withIndex("by_orgId_stream_version", q => q.eq("orgId", orgId).eq("stream.kind", stream.kind).eq("stream.key", stream.key).gt("version", 0)).order("desc").take(opts.limit);
      return (await Promise.all(entries.map(e => read(ctx, e._id)))).filter((r): r is Version => !!r);
    }
    const legacy = await ctx.db.query("automationVersions").withIndex("by_ruleId_and_version", q => q.eq("ruleId", rule._id)).order("desc").take(opts.limit);
    return legacy.map(r => legacyView(r, rule));
  }
  const result = new Map<VersionId, Version>();
  if (opts.status === "proposed") {
    for (const draft of await ctx.db.query("configDrafts").withIndex("by_orgId_kind_createdAt", q => q.eq("orgId", orgId).eq("stream.kind", "automation_rule")).order("desc").take(opts.limit)) {
      const row = await read(ctx, draft.entryId); if (row) result.set(row._id, row);
    }
  } else {
    for await (const entry of ctx.db.query("configEntries").withIndex("by_orgId_kind_createdAt", q => q.eq("orgId", orgId).eq("stream.kind", "automation_rule")).order("desc")) {
      const version = opts.status === "rejected" && "discard" in entry.body ? entry.body.discard : opts.status === "approved" && "publish" in entry.body ? entry.body.publish : (entry.restoredFrom !== undefined || ("doc" in entry.body && entry.body.live)) && opts.status === "approved" ? entry.version : undefined;
      if (version !== undefined) { const doc = await entryOf(ctx, orgId, entry.stream, version); const row = doc ? await read(ctx, doc._id) : null; if (row) result.set(row._id, row); }
      if (result.size >= opts.limit) break;
    }
  }
  let legacyCount = 0;
  for await (const legacy of ctx.db.query("automationVersions").withIndex("by_orgId_and_status", q => q.eq("orgId", orgId).eq("status", opts.status!)).order("desc")) {
    const rule = legacy.ruleId ? await ctx.db.get(legacy.ruleId) : null;
    if (await headOf(ctx, orgId, streamFor(rule?.configStream ?? legacy.ruleId ?? legacy._id))) continue;
    const row = legacyView(legacy, rule);
    if (row.status === opts.status) { result.set(row._id, row); legacyCount++; }
    if (legacyCount >= opts.limit) break;
  }
  return [...result.values()].sort((a,b) => opts.status === "proposed" ? b.createdAt - a.createdAt : (b.decidedAt ?? 0) - (a.decidedAt ?? 0)).slice(0, opts.limit);
}
export async function decide(ctx: MutationCtx, row: Version, actor: Actor, kind: "publish" | "discard", reason?: string) {
  const legacy = ctx.db.normalizeId("automationVersions", row._id);
  if (legacy) await migrate(ctx, (await ctx.db.get(legacy))!);
  await write(ctx, row.orgId, row.stream, { kind, version: row.version, ...(reason ? { reason } : {}) }, actor);
}
export async function atVersion(ctx: QueryCtx, rule: Doc<"automationRules">, version: number): Promise<Version | null> {
  const stream = streamFor(rule.configStream ?? rule._id);
  if (await headOf(ctx, rule.orgId, stream)) { const entry = await entryOf(ctx, rule.orgId, stream, version); return entry ? read(ctx, entry._id) : null; }
  const legacy = await ctx.db.query("automationVersions").withIndex("by_ruleId_and_version", q => q.eq("ruleId", rule._id).eq("version", version)).unique();
  return legacy ? legacyView(legacy, rule) : null;
}
