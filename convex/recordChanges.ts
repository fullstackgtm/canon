/**
 * What changed in a workspace's records since a cursor, for an agent that has no public endpoint a webhook could reach
 * (docs/record-api.md "Change feed"). It reads the ledger as record webhooks do (convex/recordWebhooks.ts) and shows
 * each caller only the records and fields their role sees. Nothing is stored for a reader: the cursor holds its place.
 */
import { ConvexError, v, type Infer } from "convex/values";
import { action, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { orgObjectDefs } from "./ledgerFeed";
import { agentClientOf, getCurrentUser } from "./lib";
import { hiddenFields, narrowsReads, viewerAccessHash } from "./lib/access";
import { agentVia, PAIRED_CLIENT_PREFIX } from "./lib/agents/attribution";
import { ID } from "./lib/canon/identity";
import type { EntryBody } from "./lib/objects/fold";
import { associationObjectDef } from "./lib/objects/registry";
import { wireSize } from "./lib/objects/tail";
import { entryActor, fromStored } from "./lib/objects/validators";
import { SHARDS } from "./lib/objects/write";
import { CHANGES_DEFAULT, CHANGES_MAX, cursorOf, parseCursor, positionOf, shardsToRead, withoutHidden, type Ledger, type Position } from "./lib/recordChanges";
import { eventOf, RECORD_EVENTS } from "./lib/recordWebhooks";
import { admitThenRead, registerIdsOfStreams, type StreamRef } from "./lib/scopedRecordClient";
import { registerIdOf } from "./objects";
import { accessFor, sightJudge, type PendingSight } from "./permissions";
import { callerClient, clientFor, requireCaller, waitForProjector } from "./records";

/** What one page reads of the ledger, over all shards; it stops at the shard that crosses it. */
const PAGE_BYTES = 2_000_000;
const ASSOCIATION = associationObjectDef().apiName;

const change = v.object({
  event: v.union(...RECORD_EVENTS.map((event) => v.literal(event))),
  object: v.string(), id: v.string(), changedFields: v.array(v.string()), values: v.record(v.string(), v.any()),
  version: v.number(), at: v.string(), seq: v.number(), shard: v.number(), eventId: v.string(),
  by: entryActor,
  via: v.optional(agentVia.fields.name),
  mine: v.boolean(),
});
const answer = v.object({ changes: v.array(change), cursor: v.string(), hasMore: v.boolean() });
type Answer = Infer<typeof answer>;

const listArgs = {
  cursor: v.optional(v.string()),
  from: v.optional(v.literal("start")),
  limit: v.optional(v.number()),
  objects: v.optional(v.array(v.string())),
  events: v.optional(v.array(v.string())),
};

/** A page before its register ids are filled in: `unnamed` are the companies and people Convex has none for, whose changes carry their stream id. */
type Named = Answer & { unnamed: StreamRef[] };
type Read = { pending: PendingSight[]; to: Position; value: Named };

/** One page as the signed-in caller sees it. `to` holds a second read to the entries the first one covered; `viewer` is the access `admitted` was judged with. */
export const page = internalQuery({
  args: { ...listArgs, to: v.optional(v.array(v.number())), admitted: v.array(v.string()), viewer: v.string() },
  handler: async (ctx, args): Promise<Read> => {
    const user = await getCurrentUser(ctx);
    if (!user) throw new ConvexError("Not authenticated");
    const { orgId } = user;
    const headRows = await ctx.db.query("ledgerShardHeads").withIndex("by_orgId_shard", (q) => q.eq("orgId", orgId)).take(SHARDS);
    const ledger: Ledger = {
      heads: Object.fromEntries(headRows.map((r) => [String(r.shard), r.seq])),
      epoch: headRows.length ? Math.floor(Math.min(...headRows.map((r) => r._creationTime))) : 0,
    };
    const end = positionOf(ledger.heads);
    let after: Position = args.from ? end.map(() => 0) : end;
    if (args.cursor !== undefined) {
      const read = parseCursor(args.cursor, orgId, ledger);
      if ("error" in read) throw new ConvexError(read.error);
      after = read.position;
    }
    const until = args.to ?? end;
    const shards = shardsToRead(after, until);
    const limit = args.limit ?? CHANGES_DEFAULT;
    // The second read takes what the first one did, so only the first is held to a share of the page.
    const share = args.to ? { rows: Infinity, bytes: Infinity } : { rows: Math.max(1, Math.floor(limit / shards.length)), bytes: PAGE_BYTES / shards.length };
    const next = [...after];
    const rows: Doc<"ledgerEntries">[] = [];
    let bytes = 0;
    for (const shard of shards) {
      if (!args.to && (rows.length >= limit || bytes >= PAGE_BYTES)) break;
      let [taken, size] = [0, 0];
      for await (const row of ctx.db.query("ledgerEntries").withIndex("by_orgId_shard_seq", (q) => q.eq("orgId", orgId).eq("shard", shard).gt("seq", after[shard]!).lte("seq", until[shard]!))) {
        // An entry too large for the share was read all the same, so the page counts it.
        const n = wireSize(row);
        bytes += n;
        if (taken && size + n > share.bytes) break;
        rows.push(row);
        next[shard] = row.seq;
        size += n;
        if (++taken >= share.rows) break;
      }
    }

    const defs = new Map((await orgObjectDefs(ctx, orgId)).map((def) => [def.apiName, def]));
    const unknown = args.objects?.find((object) => !defs.has(object));
    if (unknown !== undefined) throw new ConvexError(`Unknown object ${unknown}`);
    const access = await accessFor(ctx, user);
    if ((await viewerAccessHash(orgId, user._id, access)) !== args.viewer) throw new ConvexError("Your access changed while this was being read. Try again.");
    const judge = sightJudge(ctx, [access], new Set(args.admitted));
    // A link names two records, and its entry can't be judged by either: only a role that sees everything reads one.
    const links = !narrowsReads(access);
    const client = await agentClientOf(ctx);
    // A pairing is one agent's; an app a person signed in to, and Ask Canon, share one client among members.
    const mine = (row: Doc<"ledgerEntries">) => client !== null && row.via?.client === client
      && (client.startsWith(PAIRED_CLIENT_PREFIX) || (row.actor.kind === "user" && row.actor.id === user._id));
    const seen = new Map<Id<"canonEntities">, string | null>();
    const unnamed: StreamRef[] = [];
    const changes: Answer["changes"] = [];
    for (const row of rows) {
      if ((args.objects && !args.objects.includes(row.object)) || (row.object === ASSOCIATION && !links)) continue;
      const event = eventOf({ ...row, body: fromStored<EntryBody>(row.body) }, defs.get(row.object), "");
      if (!event || (args.events && !args.events.includes(event.event))) continue;
      const visible = withoutHidden(event, hiddenFields(access, row.object));
      if (!visible) continue;
      if (!seen.has(row.streamId)) {
        const entity = await ctx.db.get(row.streamId);
        let id: string | null = entity && entity.orgId === orgId && (await judge.entity(entity)) ? entity._id : null;
        // A company or person goes by its register id everywhere else in the record API.
        if (entity && id && (row.object === "account" || row.object === "contact")) {
          const recordId = await registerIdOf(ctx, entity, row.object);
          if (recordId) id = recordId;
          else {
            const key = row.object === "account" ? ID.domain : ID.email;
            const ids = await ctx.db.query("canonExternalIds").withIndex("by_entityId", (q) => q.eq("entityId", entity._id)).take(50);
            unnamed.push({ object: row.object, stream: entity._id, keys: ids.flatMap((x) => (x.provider === key ? [x.externalId] : [])) });
          }
        }
        seen.set(row.streamId, id);
      }
      const id = seen.get(row.streamId);
      if (id) changes.push({ ...visible, id, by: row.actor, ...(row.via ? { via: row.via.name } : {}), mine: mine(row) });
    }
    return { pending: judge.pending, to: next, value: { changes, unnamed, cursor: cursorOf(orgId, ledger.epoch, next), hasMore: end.some((seq, shard) => seq > next[shard]!) } };
  },
});

export const list = action({
  args: listArgs,
  returns: answer,
  handler: async (ctx, args): Promise<Answer> => {
    const caller = await requireCaller(ctx, { read: true });
    if (args.cursor !== undefined && args.from) throw new ConvexError("Pass cursor or from, not both.");
    if (args.limit !== undefined && !(Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= CHANGES_MAX)) throw new ConvexError(`limit must be a whole number from 1 to ${CHANGES_MAX}.`);
    const unknown = args.events?.find((event) => !(RECORD_EVENTS as readonly string[]).includes(event));
    if (unknown !== undefined) throw new ConvexError(`Unknown event ${unknown}. Use ${RECORD_EVENTS.join(", ")}.`);
    const client = callerClient(ctx, caller);
    const viewer = await viewerAccessHash(caller.orgId, caller.userId, caller.access);
    // The record service judges companies and people for a role that sees only some, so it must hold what this page
    // covers: a record it does not know yet would be left out while the cursor moved past it.
    let to: Position | undefined;
    const { unnamed, ...value } = await admitThenRead<Named>(client, caller.orgId, async (admitted) => {
      const read: Read = await ctx.runQuery(internal.recordChanges.page, { ...args, admitted, viewer, ...(to ? { to: [...to] } : {}) });
      if (!to && (read.pending.length || read.value.unnamed.length)) await waitForProjector(ctx, client, caller.orgId);
      to = read.to;
      return read;
    });
    if (!unnamed.length) return value;
    const ids = await registerIdsOfStreams(clientFor(ctx), caller.orgId, unnamed);
    return { ...value, changes: value.changes.map((c) => ({ ...c, id: ids.get(c.id) ?? c.id })) };
  },
});
