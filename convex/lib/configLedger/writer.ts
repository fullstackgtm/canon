import type { Infer } from "convex/values";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import type { Doc, Id } from "../../_generated/dataModel";
import { openVersions, transition, type Command, type Entry, type Head } from "./core";
import { actor as actorValidator } from "./validators";
import { agentClientOf } from "../../lib";
export type Actor = Infer<typeof actorValidator>;
export type Stream = { kind: string; key: string };
export async function actorOf(ctx: QueryCtx, person: Id<"users">, agent?: string | null): Promise<Actor> {
  const client = agent ?? await agentClientOf(ctx);
  return { person, via: client ? { agent: client } : "app" };
}
export const headOf = (ctx: QueryCtx, orgId: Id<"organizations">, stream: Stream) => ctx.db.query("configStreamHeads").withIndex("by_orgId_stream", q => q.eq("orgId", orgId).eq("stream.kind", stream.kind).eq("stream.key", stream.key)).unique();
export const entryOf = (ctx: QueryCtx, orgId: Id<"organizations">, stream: Stream, version: number) => ctx.db.query("configEntries").withIndex("by_orgId_stream_version", q => q.eq("orgId", orgId).eq("stream.kind", stream.kind).eq("stream.key", stream.key).eq("version", version)).unique();
export const draftOf = (ctx: QueryCtx, orgId: Id<"organizations">, stream: Stream, version: number) => ctx.db.query("configDrafts").withIndex("by_orgId_stream_version", q => q.eq("orgId", orgId).eq("stream.kind", stream.kind).eq("stream.key", stream.key).eq("version", version)).unique();
export const decisionOf = (ctx: QueryCtx, orgId: Id<"organizations">, stream: Stream, version: number) => ctx.db.query("configEntries").withIndex("by_orgId_stream_decisionFor", q => q.eq("orgId", orgId).eq("stream.kind", stream.kind).eq("stream.key", stream.key).eq("decisionFor", version)).unique();
async function clearDrafts(ctx: MutationCtx, orgId: Id<"organizations">, stream: Stream) {
  for await (const row of ctx.db.query("configDrafts").withIndex("by_orgId_stream_version", q => q.eq("orgId", orgId).eq("stream.kind", stream.kind).eq("stream.key", stream.key))) await ctx.db.delete(row._id);
}
export async function write(ctx: MutationCtx, orgId: Id<"organizations">, stream: Stream, command: Command<unknown>, actor: Actor, note?: string) {
  const stored = await headOf(ctx, orgId, stream);
  const head = stored ?? { seq: 0, latest: 0, live: null };
  const target = "version" in command ? await entryOf(ctx, orgId, stream, command.version) : null;
  const draft = target?.version !== undefined ? await draftOf(ctx, orgId, stream, target.version) : null;
  const next = transition(head, target, command, actor, Date.now(), !!draft);
  const id = await ctx.db.insert("configEntries", { orgId, stream, ...next.entry, actor, ...(note ? { note } : {}) });
  if (next.head.live !== head.live || command.kind === "remove") await clearDrafts(ctx, orgId, stream);
  else if (command.kind === "discard" && draft) await ctx.db.delete(draft._id);
  if (command.kind === "draft") await ctx.db.insert("configDrafts", { orgId, stream, version: next.entry.version!, entryId: id, createdAt: next.entry.createdAt });
  if (stored) await ctx.db.patch(stored._id, next.head);
  else await ctx.db.insert("configStreamHeads", { orgId, stream, ...next.head, owner: { workspace: true } });
  return (await ctx.db.get(id))!;
}
export async function importHistory(ctx: MutationCtx, orgId: Id<"organizations">, stream: Stream, entries: Array<Entry<unknown> & { actor: Actor }>, head: Head) {
  if (await headOf(ctx, orgId, stream)) return;
  const open = openVersions(entries);
  for (const entry of entries) {
    const entryId = await ctx.db.insert("configEntries", { orgId, stream, ...entry });
    if (entry.version !== undefined && open.has(entry.version)) await ctx.db.insert("configDrafts", { orgId, stream, version: entry.version, entryId, createdAt: entry.createdAt });
  }
  await ctx.db.insert("configStreamHeads", { orgId, stream, ...head, owner: { workspace: true } });
}
export async function liveDoc(ctx: QueryCtx, orgId: Id<"organizations">, stream: Stream): Promise<unknown | null> {
  const head = await headOf(ctx, orgId, stream);
  if (head?.live == null) return null;
  const entry = await entryOf(ctx, orgId, stream, head.live);
  if (!entry || !("doc" in entry.body)) throw new Error("Live document missing");
  return entry.body.doc;
}
export async function restoreArchiveRow(ctx: MutationCtx, table: "configEntries" | "configStreamHeads", row: Record<string, unknown>): Promise<string> {
  if (table === "configEntries") {
    const entry = row as Omit<Doc<"configEntries">, "_id" | "_creationTime">;
    const duplicate = await ctx.db.query("configEntries").withIndex("by_orgId_stream_seq", q => q.eq("orgId", entry.orgId).eq("stream.kind", entry.stream.kind).eq("stream.key", entry.stream.key).eq("seq", entry.seq)).unique();
    if (!Number.isSafeInteger(entry.seq) || entry.seq < 1 || duplicate) throw new Error("Invalid or duplicate configuration sequence in archive");
    if ("doc" in entry.body) {
      if (entry.version === undefined || !Number.isSafeInteger(entry.version) || entry.version < 1 || await entryOf(ctx, entry.orgId, entry.stream, entry.version)) throw new Error("Invalid or duplicate configuration version in archive");
    } else if (entry.version !== undefined) throw new Error("Only documents have a configuration version");
    return ctx.db.insert("configEntries", entry);
  }
  const head = row as Omit<Doc<"configStreamHeads">, "_id" | "_creationTime">;
  if (await headOf(ctx, head.orgId, head.stream)) throw new Error("Duplicate configuration stream in archive");
  const entries = await ctx.db.query("configEntries").withIndex("by_orgId_stream_seq", q => q.eq("orgId", head.orgId).eq("stream.kind", head.stream.kind).eq("stream.key", head.stream.key)).collect();
  const documents = entries.filter(e => e.version !== undefined);
  if (entries.some((e, i) => e.seq !== i + 1) || documents.some((e, i) => e.version !== i + 1) || head.seq !== entries.length || head.latest !== documents.length) throw new Error("Configuration archive has a gap or an invalid head");
  const open = openVersions(entries);
  for (const entry of entries) if (entry.version !== undefined && open.has(entry.version)) await ctx.db.insert("configDrafts", { orgId: head.orgId, stream: head.stream, version: entry.version, entryId: entry._id, createdAt: entry.createdAt });
  return ctx.db.insert("configStreamHeads", head);
}
