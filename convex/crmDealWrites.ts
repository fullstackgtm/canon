/**
 * Writes a deal's stage, amount and close date to its CRM after a person changed them in Canon
 * (docs/crm-deal-writeback.md). Everything that decides is a transaction here; the requests are in crmDealActions.ts.
 * Each pass compares the CRM with what waits and does one thing: send, settle, or say why not. Whatever became of a
 * request, the next pass compares again.
 */
import { v, type Infer } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { crmFollowsKey, readDealDef, saveDealValues, stagesNear } from "./canon";
import { dealOfStream } from "./dealCommittee";
import * as hubspot from "./hubspot";
import * as salesforce from "./salesforce";
import { orgPipelines } from "./pipelines";
import { crmDealValues, type DealValues } from "./lib/canon/dealLedger";
import { providerModifiedAt } from "./lib/canon/ledger";
import { groupFields, groupOf, settleFieldClaims } from "./lib/canon/personHold";
import type { FactValue } from "./lib/canon/policy";
import { crmCreatedAt } from "./lib/crmCreatedAt";
import { crmConnection, crmProvider } from "./lib/crmHistory";
import { canonStage, crmStage, DEAL_PROPERTY, dealDigest, dealProperties, dealRequest, mappedDealFields, saidIn, saidValue, sameSaid, SENDS_KEPT, wanted, type DealField, type DealIntent, type SaidValue, type StageWords } from "./lib/crmDeals";
import { saidNow, stillSays } from "./lib/crmDealQueue";
import { entryReason, roleKeeping, type EntryReason } from "./lib/crmEntries";
import { allowedSince, entryGrantKey, grantStop, latestGrant, roleRulesOf } from "./lib/crmEntryGrants";
import { again, crmOf, LEASE_MS, settle, step } from "./lib/crmEntryQueue";
import { fieldClaimStore } from "./lib/fieldClaimStore";
import { dealSyncValues, syncDealRow } from "./lib/hubspotSyncValue";
import { resolveObjectDef, STANDARD_OBJECTS, type PicklistOption } from "./lib/objects/registry";
import { stageOf, stageOutcome } from "./lib/pipelines";

type Row = Doc<"crmEntryWrites">;
type Live = Infer<typeof syncDealRow>;
const USERS_MAX = 2_000;
/** Salesforce dates a change by the second. */
export const SECOND_OVER_MS = 3_000;

/** Why no deal is written now, or null. */
async function stopOf(ctx: QueryCtx, orgId: Id<"organizations">, grant: Doc<"crmEntryGrants"> | null): Promise<EntryReason | null> {
  if (!grant?.kinds.includes("deal")) return "off";
  return await grantStop(ctx, grant) ?? (roleKeeping(await roleRulesOf(ctx, orgId), "deal") ? "role" : null);
}
/** Something was sent whose outcome nobody has read yet. */
const sentSome = (row: Row) => Boolean(row.deal?.sent?.length);

/**
 * What to read in the CRM for a waiting deal. Null when nothing is written now; the claim says why. What was sent
 * already is read back even so. `tick`: the step this is; an edit since has its own.
 */
export const toRead = internalQuery({
  args: { id: v.id("crmEntryWrites"), tick: v.number() },
  returns: v.union(v.null(), v.object({ orgId: v.id("organizations"), provider: crmProvider, portal: v.string(), crmId: v.string(), /** Whether a stage waits, which needs the stages it can go to. */ stage: v.boolean() })),
  handler: async (ctx, { id, tick }) => {
    const row = await ctx.db.get(id);
    if (row?.state !== "waiting" || row.tick !== tick || !row.deal) return null;
    const provider = crmOf(row);
    const grant = await latestGrant(ctx, row.orgId, provider);
    const portal = !(await stopOf(ctx, row.orgId, grant)) ? grant!.portal : sentSome(row) ? row.portal : undefined;
    return portal ? { orgId: row.orgId, provider, portal, crmId: row.deal.crmId, stage: row.deal.intents.some((i) => i.field === "stage") } : null;
  },
});

const optionsOf = async (ctx: MutationCtx, orgId: Id<"organizations">): Promise<readonly PicklistOption[]> => {
  const stage = resolveObjectDef(STANDARD_OBJECTS.deal, (await readDealDef(ctx, orgId)).ext).byApiName.get("stage");
  return stage && "options" in stage ? stage.options : [];
};

/** The CRM's owner as the member a sync gives the deal to (hubspot.ts, salesforce.ts upsertOwners). */
const ownerOf = async (ctx: MutationCtx, orgId: Id<"organizations">, crmOwnerId: string | undefined) =>
  crmOwnerId ? (await ctx.db.query("users").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(USERS_MAX)).find((u) => u.crmOwnerId === crmOwnerId)?._id : undefined;

/**
 * The values of a field's group as the CRM has them. A forecast a person set apart from the stage both agree on stays
 * theirs. The stage's own stays too with HubSpot, which has none; Salesforce has set its own with the stage.
 */
async function groupThere(ctx: MutationCtx, deal: Doc<"deals">, field: DealField, live: Live, words: StageWords): Promise<DealValues> {
  const says = crmDealValues(dealSyncValues(live)) as Record<string, FactValue>;
  const out = Object.fromEntries(groupFields("deal", groupOf("deal", field)).filter((f) => f in says).map((f) => [f, says[f]]));
  if (field !== "stage" || !deal.stage || !live.stage || canonStage(words, live.stage) !== deal.stage) return out;
  const found = stageOf(await orgPipelines(ctx, deal.orgId), deal.stage);
  const own = found && stageOutcome(found.stage);
  if (!own) return out;
  if (deal.forecastCategory !== own.forecastCategory || deal.probability !== own.probability) { delete out.forecastCategory; delete out.probability; }
  else if (words.crm === "hubspot") Object.assign(out, { forecastCategory: deal.forecastCategory, probability: deal.probability });
  return out;
}

/** Two people's and the CRM's word on a field, kept for the page to show, also when this very record was read before. */
async function recordClash(ctx: MutationCtx, row: Row, deal: Doc<"deals">, field: DealField, live: Live, words: StageWords) {
  const says = crmDealValues(dealSyncValues({ ...live, ...(live.stage ? { stage: canonStage(words, live.stage) } : {}) })) as Record<string, FactValue>;
  // A sync fills in a day where HubSpot has none. Nobody set that one, and there is none to use here: the deal's line says so and offers Canon's.
  if (field === "closeDate" && saidIn(live.rawData, words.crm)?.closeDate === null) return clearClaims(ctx, row, field);
  const held = groupFields("deal", groupOf("deal", field)).filter((f) => f in says);
  await settleFieldClaims(fieldClaimStore(ctx), {
    orgId: row.orgId, recordId: row.streamId, object: "deal", source: { kind: words.crm, ref: `${words.crm}:${live.crmId}` }, actor: { kind: "integration" },
    values: new Map(held.map((f) => [f, says[f]])), held, current: (f) => (deal as Record<string, unknown>)[f] ?? null, now: Date.now(),
  });
}

/**
 * One pass over a waiting deal, just before its request: everything is judged again and each field compared with what
 * the CRM said a moment ago. Answers the request to make, bound to the approval, or null when there is none.
 */
export const claim = internalMutation({
  args: {
    id: v.id("crmEntryWrites"), tick: v.number(), portal: v.string(),
    /** The deal as a sync reads it; null when the CRM has none under this id. */
    live: v.union(syncDealRow, v.null()),
    /** The stages it can go to; null when the CRM doesn't say. */
    stages: v.union(v.array(v.object({ id: v.string(), pipeline: v.optional(v.string()) })), v.null()),
    /** The values the CRM had, newest first, by its property. */
    past: v.record(v.string(), v.array(v.string())),
    /** Salesforce's: the name of the opportunity's sales process, and whether products make its amount. */
    process: v.optional(v.string()), products: v.optional(v.boolean()),
  },
  returns: v.union(v.null(), v.object({ sentAt: v.number(), path: v.string(), properties: dealProperties, unmodifiedSince: v.optional(v.string()) })),
  handler: async (ctx, a) => {
    const row = await ctx.db.get(a.id);
    if (row?.state !== "waiting" || row.tick !== a.tick || !row.deal) return null;
    const line = row.deal, crm = crmOf(row);
    const out = async (reason: EntryReason) => { await settle(ctx, row, reason); return null; };
    const grant = await latestGrant(ctx, row.orgId, crm);
    // Nothing goes any more, but what was sent already and is there is still settled.
    const stop = await stopOf(ctx, row.orgId, grant);
    if (stop && !sentSome(row)) return out(stop);
    const deal = await dealOfStream(ctx, row.orgId, row.streamId);
    if (!deal || deal.archivedAt !== undefined) return out("deleted");
    if (deal.crmProvider !== crm || deal.crmId !== line.crmId) return out("gone");
    // Nothing was read, as something stood in the way until a moment ago: `advance` comes back.
    if (!a.portal) return null;
    if (a.portal !== (stop ? row.portal : grant!.portal)) return out(stop ?? "portal");
    // The same id can name another deal in a portal connected since. No two were made at the same millisecond.
    const made = crmCreatedAt(deal.rawData, crm);
    const live = a.live, now = live && saidIn(live.rawData, crm);
    if (!live || !now || live.crmId !== line.crmId || made === undefined || crmCreatedAt(live.rawData, crm) !== made) return out("gone");
    const connection = await crmConnection(ctx, row.orgId, crm);
    // A sync read a newer one meanwhile, from what is connected now.
    if (saidNow(deal, crm, connection) && (providerModifiedAt(live.rawData) ?? Infinity) < (providerModifiedAt(deal.rawData) ?? -Infinity)) {
      await readAgain(ctx, row);
      return null;
    }

    const words: StageWords = { crm, options: await optionsOf(ctx, row.orgId), near: await stagesNear(ctx, deal) };
    const mapped = new Set(mappedDealFields(connection?.fieldMappings, crm));
    // An opportunity stays in its sales process. A stage of another pipeline can have a name that this process has too.
    const own = a.process === undefined ? undefined : (await orgPipelines(ctx, row.orgId)).find((p) => p.name === a.process);
    const stages = own && !own.stages.some((s) => s.value === deal.stage) ? [] : a.stages;
    const before = new Map(line.sent?.map((s) => [s.field, s]));
    const follows = new Set((await crmFollowsKey(ctx, row.orgId, crm)).split(","));
    const said = await Promise.all(line.intents.map(async (i) => {
      const want = mapped.has(i.field) ? { reason: "mapped" as const } : i.field === "stage" && !stages ? { reason: "stages" as const }
        : wanted(i.field, i.value, { words, stages: stages ?? [], currency: i.currency, crmCurrency: live.currency, products: a.products });
      const sent = before.get(i.field);
      const took = sent !== undefined && sent.ok && "value" in want && sameSaid(sent.value, want.value);
      return { i, want, sent, still: stillSays(deal, i), took, off: !took && !stop && !(await allowedSince(ctx, grant!, i.grantId, "deal")) };
    }));
    // Only what a person set and the deal still says, under an approval that held since, and no field that always follows the CRM by now. An edit goes whole.
    const broken = new Set(said.filter((s) => !s.took && (!s.still || s.off || follows.has(groupOf("deal", s.i.field)))).map((s) => s.i.save));
    const lapsed = said.some((s) => s.off && s.still);
    const judged: Array<{ i: DealIntent; is: EntryReason | "there" | "go"; want: SaidValue }> = [];
    for (const { i, want, sent, still, took } of said) {
      if (!still || (broken.has(i.save) && !took)) continue;
      const there = now[i.field];
      const is = "reason" in want ? want.reason
        // The CRM took it. If it says something else now, its own automation, or someone, moved it on since.
        // A date it cleared since is asked about, as Canon needs one.
        : (took && !(i.field === "closeDate" && there === null)) || sameSaid(there, want.value) ? "there" as const
        : stop ? stop
        : there === i.base || (sent !== undefined && sameSaid(there, sent.value)) ? "go" as const : "changed_there" as const;
      judged.push({ i, is, want: "value" in want ? want.value : null });
    }
    // The fields of one edit go together or not at all.
    const stuck = new Map(judged.filter((j) => j.is !== "there" && j.is !== "go").map((j) => [j.i.save, j.is as EntryReason]));
    const go = judged.filter((j) => j.is === "go" && !stuck.has(j.i.save));
    const settled = judged.filter((j) => j.is === "there");
    const clashes = judged.filter((j) => j.is === "changed_there");
    const replaced = (line.sent ?? []).flatMap(({ field, value, ok }) => (ok ? replacedBy(field, value, a.past[DEAL_PROPERTY[crm][field]], line) : []));

    if (settled.length || clashes.length || line.sent?.some((s) => s.ok)) {
      const primaryRepId = await ownerOf(ctx, row.orgId, live.crmOwnerId);
      const there = { ...live, ...(primaryRepId ? { primaryRepId } : {}) };
      if (crm === "hubspot") await hubspot.upsertDeal(ctx, row.orgId, there, await hubspot.dealSync(ctx, row.orgId), true);
      else await salesforce.upsertDeal(ctx, row.orgId, there, await salesforce.dealSync(ctx, row.orgId, connection?.instanceUrl ?? ""), true);
      for (const { i } of settled) {
        const at = (await ctx.db.get(deal._id))!;
        // Dated by the CRM's clock, so a change made there a second later wins, but never before the edit it settles.
        const person = await heldSince(ctx, row, i.field);
        const asOf = Math.max(Math.min(providerModifiedAt(live.rawData) ?? Date.now(), Date.now()), person + 1);
        await saveDealValues(ctx, at, { kind: crm, crmId: live.crmId, takenBy: i.by }, await groupThere(ctx, at, i.field, live, words), { asOf, sent: true });
        // What the CRM says now is what Canon says, unless a forecast is a person's own.
        await clearClaims(ctx, row, i.field);
      }
      const after = (await ctx.db.get(deal._id))!;
      for (const { i } of clashes) await recordClash(ctx, row, after, i.field, live, words);
    }

    const intents = judged.filter((j) => j.is !== "there").map(({ i, is }): DealIntent => {
      const sent = before.get(i.field);
      return { ...i, clash: is === "changed_there" ? true : undefined, // What goes now replaces what this read saw, a value of theirs whose answer was lost included.
        ...(is === "go" ? { base: now[i.field] } : sent?.ok ? { base: sent.value } : {}) };
    });
    const seen = [...(line.replaced ?? []).filter((r) => !replaced.some((x) => x.field === r.field)), ...replaced];
    const next = { ...line, intents, asks: undefined, replaced: seen.length ? seen : undefined };
    // What an unanswered request may still have done stays known.
    const unclear = (line.sent ?? []).filter((s) => !s.ok && !go.some((g) => g.i.field === s.field));
    if (!go.length) {
      const reason = intents.length ? [...stuck.values()].sort((x, y) => Number(y === "changed_there") - Number(x === "changed_there"))[0] : lapsed ? "off" as const : null;
      await step(ctx, row, { deal: { ...next, sent: undefined }, state: reason ? "refused" : "written", reason: reason ?? undefined, said: reason === "no_stage" ? words.options.find((o) => o.value === deal.stage)?.label : undefined }, null);
      return null;
    }
    // This pass read back what was sent. An edit made since has its own time.
    if (row.dueAt > Date.now()) {
      await step(ctx, row, { deal: { ...next, sent: (line.sent ?? []).filter((s) => !s.ok) }, tries: 0 }, row.dueAt);
      return null;
    }

    const key = await entryGrantKey();
    if (!key) return out("reapprove");
    const has = (field: DealField) => go.find((g) => g.i.field === field);
    const stage = has("stage"), amount = has("amount"), closeDate = has("closeDate");
    const request = dealRequest(crm, live.crmId, {
      ...(stage ? { stage: crmStage(words, stages ?? [], stage.i.value)! } : {}), ...(amount ? { amount: amount.want } : {}),
      // Salesforce can set another day itself as an opportunity closes. When the person set none it gets the one it has, never one of Canon's nobody chose.
      ...(closeDate ? { closeDate: closeDate.want } : crm === "salesforce" && stage && deal.isClosed && now.closeDate ? { closeDate: now.closeDate } : {}),
    }, providerModifiedAt(live.rawData));
    const at = Date.now();
    const send = { at, grantId: grant!._id, by: [...new Set(go.map((g) => g.i.by))], fields: go.map((g) => g.i.field), digest: await dealDigest(key, grant!.signature, grant!.portal, request) };
    const sent = [...unclear, ...go.map((g) => ({ field: g.i.field, value: g.want, ok: false }))];
    await step(ctx, row, {
      deal: { ...next, sent, sends: [...line.sends, send].slice(-SENDS_KEPT) },
      state: "sending", sentAt: at, portal: grant!.portal, grantId: grant!._id, digest: send.digest, reason: undefined, said: undefined,
    }, at + LEASE_MS);
    return { sentAt: at, ...request };
  },
});

/** The CRM changed while it was read: soon again. */
export const later = internalMutation({
  args: { id: v.id("crmEntryWrites"), tick: v.number() },
  returns: v.null(),
  handler: async (ctx, { id, tick }) => {
    const row = await ctx.db.get(id);
    if (row?.state === "waiting" && row.tick === tick) await readAgain(ctx, row);
    return null;
  },
});
/** `advance` counted this try already. */
const readAgain = (ctx: MutationCtx, row: Row) => again(ctx, { ...row, tries: Math.max(0, row.tries - 1) }, { dueAt: row.dueAt, deal: row.deal });

/** What a write replaced, when that was not what Canon had read: someone changed it in the moment between. */
function replacedBy(field: DealField, value: SaidValue, past: string[] | undefined, line: NonNullable<Row["deal"]>): Array<{ field: DealField; value: SaidValue }> {
  const said = (past ?? []).map((x) => saidValue(field, x));
  const ours = said.findIndex((x) => sameSaid(x, value));
  const base = line.intents.find((i) => i.field === field)?.base;
  const was = ours >= 0 ? said[ours + 1] : undefined;
  return base === undefined || was === undefined || sameSaid(was, base) || sameSaid(was, value) ? [] : [{ field, value: was }];
}

/** When the newest value of a field's group in Canon holds from. */
async function heldSince(ctx: MutationCtx, row: Row, field: DealField): Promise<number> {
  const hot = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", row.orgId).eq("streamId", row.streamId)).unique();
  const fields = (hot?.fields ?? {}) as Record<string, { candidates?: Array<{ validFrom?: number; observedAt: number }> }>;
  return Math.max(0, ...groupFields("deal", groupOf("deal", field)).flatMap((f) => (fields[f]?.candidates ?? []).map((c) => c.validFrom ?? c.observedAt)));
}

async function clearClaims(ctx: MutationCtx, row: Row, field: DealField) {
  const store = fieldClaimStore(ctx);
  for (const c of await store.of(row.orgId, row.streamId)) if (c.provider === crmOf(row) && c.field === groupOf("deal", field)) await store.remove(row.orgId, c.id);
}

/** What became of the request claimed at `sentAt`. */
export const answered = internalMutation({
  args: {
    id: v.id("crmEntryWrites"), sentAt: v.number(),
    answer: v.union(v.literal("written"), v.literal("later"), v.literal("unknown"), entryReason),
    asks: v.array(v.string()),
    /** The CRM's own words for a refusal. */
    said: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const row = await ctx.db.get(a.id);
    if (!row?.deal || row.state !== "sending" || row.sentAt !== a.sentAt) return null;
    const line = row.deal;
    const now = Date.now();
    const asked = line.sends.at(-1)?.fields ?? [];
    const others = (line.sent ?? []).filter((s) => !asked.includes(s.field));
    if (a.answer === "written") {
      // Read back at once, or once Salesforce's second is over: another change in it would look like this one. An edit made
      // meanwhile keeps its own time (`dueAt`).
      await step(ctx, row, { state: "waiting", tries: 0, deal: { ...line, sent: line.sent?.map((s) => (asked.includes(s.field) ? { ...s, ok: true } : s)) } }, crmOf(row) === "salesforce" ? now + SECOND_OVER_MS : now);
    } else if (a.answer === "unknown") {
      await readAgain(ctx, row);
    } else if (a.answer === "later") {
      // It surely wrote nothing, so what is there next time is someone else's.
      await readAgain(ctx, { ...row, deal: { ...line, sent: others } });
    } else if (row.dueAt > now) await step(ctx, row, { state: "waiting", tries: 0, deal: { ...line, sent: others } }, row.dueAt); // Changed meanwhile: that may be what the CRM takes.
    else await step(ctx, row, { state: "refused", reason: a.answer, said: a.said, deal: { ...line, sent: others, ...(a.asks.length ? { asks: a.asks } : {}) } }, null);
    return null;
  },
});
