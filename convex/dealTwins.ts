/**
 * Deals a workspace had before it connected the CRM that has them too (docs/crm-later.md). Both HubSpot and Salesforce
 * syncs know a deal by its CRM id only, so a deal that came from a spreadsheet, another CRM's files or a person's hands
 * arrives a second time. `list` pairs them up, a person says which are one (`join`) or not (`dismiss`), and until then
 * `waiting` says how many may be counted twice.
 *
 * A join keeps the deal the workspace had, with the notes, calls, tasks, people and next step on it, and gives it the
 * CRM deal's identity: the next sync finds it by that id and writes there (lib/canon/dealJoin.ts says whose values
 * show). The CRM's copy is archived as merged into it, what was added on that copy moves over, and recordMerges keeps
 * what `split` needs to undo it all.
 */
import { ConvexError, v, type Infer } from "convex/values";
import { action, internalAction, internalMutation, internalQuery, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { edgeStore } from "./associations";
import { dealDef, dealEntity, dealStores, readDealDef, saveDealLifecycle, survivorOf } from "./canon";
import { dealOfStream, legacyRolesOf } from "./dealCommittee";
import { playOf } from "./dealPlays";
import { queueDealState } from "./dealState";
import { getCurrentUser } from "./lib";
import { lockedFields, hiddenFields, may, ownerScope } from "./lib/access";
import { linkedActivities } from "./lib/activities";
import { isKnownAttribute } from "./lib/canon/attributes";
import { crmSays, joinFields, splitFields, type JoinedField } from "./lib/canon/dealJoin";
import { dealRowPatch, ensureDealStream, type DealStores } from "./lib/canon/dealLedger";
import { claimValues, groupFields, winningFact, type CrmProvider, type FieldClaim } from "./lib/canon/personHold";
import { effectiveTime, resolveAttribute, sameValue, type FactValue } from "./lib/canon/policy";
import { can } from "./lib/capabilities";
import { dealNameKey, twinsOf, type TwinReason } from "./lib/dealTwins";
import { fieldClaimStore } from "./lib/fieldClaimStore";
import { mergedAwayEntity } from "./lib/mergedAway";
import { moveProvider } from "./lib/objects/csvMove";
import { MergeError, repointEdges, checkRepointSize, restoreEdges, seedDealRoles, type EdgeContext, type EdgeStore, type TouchedEdge } from "./lib/objects/associations";
import { project, type Fact, type FieldFold, type FoldState, type RevertedField } from "./lib/objects/fold";
import { resolveObjectDef, STANDARD_OBJECTS, type FieldValue, type ResolvedObjectDef } from "./lib/objects/registry";
import { materialize, save, WRITE_FOLD_CAP, type SaveResult } from "./lib/objects/write";
import { accountNamesByList } from "./lib/recordClient";
import { NOT_WRITTEN } from "./lib/syncUnchanged";
import { loadDef, registerIdOf } from "./objects";
import { accessFor, dealVisible } from "./permissions";
import { callerClient, clientFor, requireCaller, waitForProjector, type ActionCaller } from "./records";

type OrgId = Id<"organizations">;
const CRMS = ["hubspot", "salesforce"] as const;
const crmName: Record<CrmProvider, string> = { hubspot: "HubSpot", salesforce: "Salesforce" };
/** A workspace's own deals checked per read. */
const PAGE = 20;
/** Deals of one company, and of one name, compared with each. With more at one company, no pair there is clear. */
const NEARBY = 50;
/** CRM deals offered for one. */
const OFFERED_MAX = 10;
/** Reads one listing makes, and pairs it shows. */
const PAGES_MAX = 500;
const SHOWN_MAX = 200;
/** Pairs one call joins. */
export const JOIN_MAX = 20;
/** Rows of one kind a join moves from the CRM's copy. */
const MOVED_MAX = 50;

/** The CRMs this workspace is connected to now: only a deal one of them keeps up to date can be followed. */
async function connections(ctx: QueryCtx, orgId: OrgId) {
  const rows = await Promise.all(CRMS.map((provider) => ctx.db.query("integrations").withIndex("by_orgId_provider", (q) => q.eq("orgId", orgId).eq("provider", provider)).first()));
  return rows.filter((r) => r?.isActive) as Doc<"integrations">[];
}

const live = (d: Doc<"deals">) => d.archivedAt === undefined && d.lastSyncAt !== NOT_WRITTEN;
/** A deal no CRM keeps up to date: typed in, or from a file. */
const isOwn = (d: Doc<"deals">) => live(d) && !d.crmId;
/** A deal a CRM sync brought and nothing here started. */
const isCrm = (d: Doc<"deals">, connected: ReadonlySet<string>) => live(d) && Boolean(d.crmId) && connected.has(d.crmProvider ?? "") && d.origin === undefined;

const streamOf = async (ctx: QueryCtx, deal: Doc<"deals">) =>
  (await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", deal.orgId).eq("projectionId", deal._id)).first())?._id ?? null;

const pairKey = (a: string, b: string) => (a < b ? { a, b } : { a: b, b: a });
async function isDismissed(ctx: QueryCtx, orgId: OrgId, left: string, right: string) {
  const { a, b } = pairKey(left, right);
  return ctx.db.query("duplicateDismissals").withIndex("by_orgId_object_pair", (q) => q.eq("orgId", orgId).eq("object", "deal").eq("a", a).eq("b", b)).unique();
}

type Twin = { deal: Doc<"deals">; stream: Id<"canonEntities">; reasons: TwinReason[]; clear: boolean };

/** An id as both an export and the API write it: Salesforce's reports leave out the last 3 of its 18 characters. */
const idKey = (provider: CrmProvider, id: string) => (provider === "salesforce" ? id.slice(0, 15) : id);
const claimsOf = (ctx: QueryCtx, orgId: OrgId, provider: CrmProvider, id: string) => {
  const key = idKey(provider, id);
  return ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => {
    const of = q.eq("orgId", orgId).eq("provider", moveProvider(provider, "deal"));
    return provider === "salesforce" ? of.gte("externalId", key).lt("externalId", `${key}\uffff`) : of.eq("externalId", key);
  }).first();
};
const byCrmId = (ctx: QueryCtx, orgId: OrgId, provider: CrmProvider, id: string) => {
  const key = idKey(provider, id);
  return ctx.db.query("deals").withIndex("by_orgId_crmId", (q) => {
    const of = q.eq("orgId", orgId);
    return provider === "salesforce" ? of.gte("crmId", key).lt("crmId", `${key}\uffff`) : of.eq("crmId", key);
  }).take(5);
};

/** The CRM deals one of the workspace's own may be, likeliest first, without those a person said are different. */
async function twinsFor(ctx: QueryCtx, own: Doc<"deals">, connected: ReadonlySet<string>): Promise<{ stream: Id<"canonEntities">; twins: Twin[] } | null> {
  const { orgId } = own;
  const stream = await streamOf(ctx, own);
  if (!stream) return null;
  // The ids a file moved from one of these CRMs gave the deal (docs/crm-move.md).
  const claimed = new Map((await ctx.db.query("canonExternalIds").withIndex("by_entityId", (q) => q.eq("entityId", stream)).take(20))
    .flatMap((e) => CRMS.flatMap((p) => (connected.has(p) && e.provider === moveProvider(p, "deal") ? [[p as string, e.externalId] as const] : []))));
  const [atCompany, named, ...sameId] = await Promise.all([
    own.companyId ? ctx.db.query("deals").withIndex("by_orgId_companyId", (q) => q.eq("orgId", orgId).eq("companyId", own.companyId)).take(NEARBY + 1) : [],
    ctx.db.query("deals").withIndex("by_orgId_name", (q) => q.eq("orgId", orgId).eq("name", own.name)).take(NEARBY + 1),
    ...[...claimed].map(([p, id]) => byCrmId(ctx, orgId, p as CrmProvider, id)),
  ]);
  const near = [...new Map([...atCompany, ...named, ...sameId.flat()].map((d) => [d._id, d])).values()].filter((d) => d._id !== own._id);
  const as = (d: Doc<"deals">) => ({ id: d._id as string, name: d.name, companyId: d.companyId, amount: d.amount, currency: d.currency, closeDate: d.closeDate, isClosed: d.isClosed, isWon: d.isWon, doc: d });
  const crm = near.filter((d) => isCrm(d, connected)).map(as);
  if (!crm.length) return null;
  const rivals = atCompany.length > NEARBY ? Infinity
    : near.filter((d) => isOwn(d) && d.companyId === own.companyId && dealNameKey(d.name) === dealNameKey(own.name)).length;
  const found = twinsOf(as(own), crm, rivals, ({ doc }) => {
    const provider = doc.crmProvider as CrmProvider, id = claimed.get(provider);
    return id === undefined ? "none" : idKey(provider, id) === idKey(provider, doc.crmId!) ? "same" : "other";
  });
  // A pair someone joined and took apart again is theirs to settle: never joined with the clear ones.
  const undone = new Set(!found.some((f) => f.clear) ? [] : (await ctx.db.query("recordMerges")
    .withIndex("by_orgId_survivorStream_undoneAt", (q) => q.eq("orgId", orgId).eq("survivorStream", stream).gt("undoneAt", 0)).order("desc").take(10)).flatMap((m) => m.losers.map((l) => l.stream)));
  const twins: Twin[] = [];
  for (const { deal: { doc }, reasons, clear } of found) {
    if (twins.length === OFFERED_MAX) break;
    const twin = await streamOf(ctx, doc);
    // The CRM's deal another of the workspace's own came from, while that one is still here.
    const claim = await claimsOf(ctx, orgId, doc.crmProvider as CrmProvider, doc.crmId!);
    const claimant = claim && claim.entityId !== stream ? await dealOfStream(ctx, orgId, claim.entityId) : null;
    if (claimant && isOwn(claimant)) continue;
    if (twin && !(await isDismissed(ctx, orgId, stream, twin))) twins.push({ deal: doc, stream: twin, reasons, clear: clear && !undone.has(twin) });
  }
  return twins.length ? { stream, twins } : null;
}

export type TwinCard = {
  /** The deal's record id (its stream). */
  id: string; name: string; company: string | null; amount: number | null; currency: string | null; closeDate: string | null; stage: string | null; ownerId: string | null; crm: CrmProvider | null;
  /** A person typed it in, so joining it takes the CRM's values over what they typed then. */
  typed: boolean;
};
export type TwinPair = { own: TwinCard; twins: Array<TwinCard & { reasons: TwinReason[]; clear: boolean }> };
type PageOf = { pairs: Array<TwinPair & { companies: string[] }>; counts: Partial<Record<CrmProvider, number>>; cursor: string | null };

/** One page of the workspace's own deals, each with the CRM deals it may be. `asCaller`: only deals the signed-in caller sees; else all, to count. */
export const page = internalQuery({
  args: { orgId: v.id("organizations"), cursor: v.union(v.string(), v.null()), asCaller: v.boolean() },
  handler: async (ctx, { orgId, cursor, asCaller }): Promise<PageOf> => {
    const none: PageOf = { pairs: [], counts: {}, cursor: null };
    const user = asCaller ? await getCurrentUser(ctx) : null;
    if (asCaller && user?.orgId !== orgId) return none;
    const access = user && await accessFor(ctx, user);
    const connected = new Set<string>((await connections(ctx, orgId)).map((c) => c.provider));
    if (!connected.size) return none;
    const rows = await ctx.db.query("deals").withIndex("by_orgId_crmId", (q) => q.eq("orgId", orgId).eq("crmId", undefined)).paginate({ cursor, numItems: PAGE });
    const sees = (d: Doc<"deals">) => !access || dealVisible(access, d);
    const hidden = new Set(access ? hiddenFields(access, "deal") : []);
    const stage = resolveObjectDef(STANDARD_OBJECTS.deal, (await readDealDef(ctx, orgId)).ext).byApiName.get("stage");
    const stages = new Map((stage && "options" in stage ? stage.options : []).map((o) => [o.value, o.label]));
    const shown = <T>(field: string, value: T | null | undefined): T | null => (hidden.has(field) ? null : value ?? null);
    const card = (d: Doc<"deals">, id: string): TwinCard => ({
      id, name: shown("name", d.name) ?? id, company: shown("companyId", d.companyId), amount: shown("amount", d.amount), currency: shown("currency", d.currency), closeDate: shown("closeDate", d.closeDate),
      stage: shown("stage", d.stage && (stages.get(d.stage) ?? d.stage)), ownerId: shown("ownerId", d.primaryRepId), crm: d.crmId ? d.crmProvider as CrmProvider : null, typed: d.origin === "manual",
    });
    const out: PageOf = { ...none, cursor: rows.isDone ? null : rows.continueCursor };
    for (const own of rows.page) {
      if (!isOwn(own) || !sees(own)) continue;
      const found = await twinsFor(ctx, own, connected);
      const twins = found?.twins.filter((t) => sees(t.deal)) ?? [];
      if (!found || !twins.length) continue;
      for (const p of new Set(twins.map((t) => t.deal.crmProvider as CrmProvider))) out.counts[p] = (out.counts[p] ?? 0) + 1;
      if (!asCaller) continue;
      out.pairs.push({
        own: card(own, found.stream),
        twins: twins.map((t) => ({ ...card(t.deal, t.stream), reasons: t.reasons.filter((r) => !hidden.has(r === "company" ? "companyId" : r) && !(r === "amount" && hidden.has("currency"))), clear: t.clear })),
        companies: hidden.has("companyId") ? [] : [own, ...twins.map((t) => t.deal)].flatMap((d) => d.companyId ?? []),
      });
    }
    return out;
  },
});

async function scan(ctx: ActionCtx, orgId: OrgId, asCaller: boolean) {
  const pairs: PageOf["pairs"] = [];
  const counts: Partial<Record<CrmProvider, number>> = {};
  let cursor: string | null = null;
  let count = 0;
  for (let i = 0; i < PAGES_MAX; i++) {
    const read: PageOf = await ctx.runQuery(internal.dealTwins.page, { orgId, cursor, asCaller });
    count += read.pairs.length;
    pairs.push(...read.pairs.slice(0, SHOWN_MAX - pairs.length));
    for (const p of CRMS) if (read.counts[p]) counts[p] = (counts[p] ?? 0) + read.counts[p];
    cursor = read.cursor;
    if (!cursor) break;
  }
  return { pairs, counts, count, exact: !cursor };
}

const maySettle = (who: { role: string; capabilities?: readonly string[] }) => can(who, "cleanup.run");

/** The deals the caller sees that may be here twice, each with the CRM deals it may be. Any deal without a pair is left out. */
export const list = action({
  args: {},
  handler: async (ctx): Promise<{ pairs: TwinPair[]; count: number; exact: boolean; canAct: boolean }> => {
    const caller = await requireCaller(ctx, { read: true });
    const found = await scan(ctx, caller.orgId as OrgId, true);
    // Deals archived by hand since the last sync settle pairs too: the notice that led here is counted again.
    if (!found.pairs.length) await ctx.scheduler.runAfter(0, internal.dealTwins.count, { orgId: caller.orgId as OrgId });
    const names = await accountNamesByList(callerClient(ctx, caller), caller.orgId, [...new Set(found.pairs.flatMap((p) => p.companies))]);
    const named = <T extends TwinCard>(c: T): T => ({ ...c, company: c.company && (names[c.company] ?? null) });
    return {
      pairs: found.pairs.map((p) => ({ own: named(p.own), twins: p.twins.map(named) })), count: found.count, exact: found.exact,
      canAct: !joinRefusal(caller, caller.access),
    };
  },
});

export const setCounts = internalMutation({
  args: { orgId: v.id("organizations"), hubspot: v.number(), salesforce: v.number() },
  returns: v.null(),
  handler: async (ctx, { orgId, ...counts }) => {
    for (const c of await connections(ctx, orgId)) {
      const count = counts[c.provider as CrmProvider];
      if ((c.dealTwins?.count ?? 0) !== count) await ctx.db.patch(c._id, { dealTwins: { count, at: Date.now() } });
    }
    return null;
  },
});

/** Count the deals that may be here twice again: after each sync has linked its deals to companies, and after someone settles some. */
export const count = internalAction({
  args: { orgId: v.id("organizations") },
  returns: v.null(),
  handler: async (ctx, { orgId }) => {
    const { counts } = await scan(ctx, orgId, false);
    await ctx.runMutation(internal.dealTwins.setCounts, { orgId, hubspot: counts.hubspot ?? 0, salesforce: counts.salesforce ?? 0 });
    return null;
  },
});

/** Each connected CRM with deals that may be here twice, and how many: null for a role that sees only some deals, whose totals leave the others out. */
export const waiting = query({
  args: {},
  handler: async (ctx): Promise<Array<{ provider: CrmProvider; count: number | null; canAct: boolean }>> => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const access = await accessFor(ctx, user);
    if (!may(access, "deal", "read")) return [];
    const all = ownerScope(access, "deal", true) === null;
    return (await connections(ctx, user.orgId)).flatMap((c) => (c.dealTwins?.count
      ? [{ provider: c.provider as CrmProvider, count: all ? c.dealTwins.count : null, canAct: !joinRefusal(user, access) }] : []));
  },
});

// ---- joining --------------------------------------------------------------------------------------------------------

/** What undoing a join needs (recordMerges.undo). */
type JoinUndo = {
  version: 1; object: "deal";
  provider: CrmProvider; crmId: string; crmUrl?: string;
  dealId: Id<"deals">; twinId: Id<"deals">; twinStream: Id<"canonEntities">;
  fields: JoinedField[];
  /** What the CRM said about fields a person held on its copy. */
  claims: Array<Omit<FieldClaim, "id">>;
  edges: TouchedEdge[];
  activityIds: string[];
  moved: { calls: Id<"callRecordings">[]; touchpoints: Id<"touchpoints">[]; suggestions: Id<"callSuggestions">[]; outcomes: Id<"winLossRecords">[] };
  own: { closedAt?: number; closing?: Doc<"deals">["closing"] };
  twin: { companyId?: string };
};
/** Leave room in the 1 MiB document for its other columns. */
const UNDO_BYTES = 900_000;

const refuse = (message: string): never => { throw new MergeError(message); };
const fail = (r: SaveResult, what: string) => {
  if (r.status === "invalid") refuse(`${what}: ${r.errors.map((e) => e.message).join("; ")}`);
  if (r.status === "conflict") refuse(`${what}: the deal changed; try again`);
};

/** A deal's fold, with the owner a row holds alone (an import from before owners went through the ledger) as its import's. */
async function foldOf(stores: DealStores, deal: Doc<"deals">, streamId: string): Promise<FoldState> {
  const read = await materialize(stores.objects, streamId, WRITE_FOLD_CAP);
  if (!read?.complete) return refuse("This deal has too much history to join safely.");
  const { state } = read;
  if (!deal.primaryRepId || state.fields.ownerId?.candidates.length) return state;
  const fieldId = "ownerId" as RevertedField["fieldId"];
  const owner: Fact = { factId: `${streamId}@row#ownerId`, fieldId, value: deal.primaryRepId, sourceKind: "import", sourceRef: `import:deal:${deal._id}`, observedAt: 1, confidence: 1 };
  return { ...state, fields: { ...state.fields, ownerId: { ...(state.fields.ownerId ?? { pending: [], observed: [] }), candidates: [owner] } } };
}

/**
 * Make `facts` and `canonFieldState`, which the receipts and the review queue read, resolve each field as its stream
 * now does: a fold put back whole appends no value, so nothing else mirrors it.
 */
async function settleFacts(ctx: MutationCtx, stores: DealStores, a: { orgId: OrgId; streamId: string; from: string; def: ResolvedObjectDef; fields: readonly RevertedField[]; now: number }) {
  const actorOf = (f: Fact) => (f.sourceKind === "user" ? { kind: "user" as const, id: f.sourceRef.replace(/^automation:.*?:user:/, "user:").split(":")[1] ?? "canon" } : { kind: "integration" as const, id: f.sourceKind });
  for (const { fieldId, fold } of a.fields) {
    if (!isKnownAttribute("opportunity", fieldId)) continue;
    const wanted = fold?.candidates ?? [];
    const rows = await stores.facts.factsFor(a.streamId, fieldId);
    const others = await stores.facts.factsFor(a.from, fieldId);
    const says = (f: Fact) => (x: (typeof rows)[number]) => x.sourceKind === f.sourceKind && x.sourceRef === `${f.sourceRef}:${fieldId}` && x.observedAt === f.observedAt && sameValue(x.value, f.value as FactValue);
    for (const row of rows) {
      const kind = wanted.find((f) => f.sourceKind === row.sourceKind);
      if (row.status === "accepted" && !(kind && (says(kind)(row) || effectiveTime(row) < effectiveTime(kind)))) await ctx.db.patch(row._id as Id<"facts">, { status: "superseded" });
    }
    for (const f of wanted) {
      const known = rows.find(says(f));
      if (known) {
        if (known.status !== "accepted") await ctx.db.patch(known._id as Id<"facts">, { status: "accepted" });
        continue;
      }
      const value = f.value as FactValue;
      if (Array.isArray(value) && a.def.byApiName.get(fieldId)?.type !== "splits") continue;
      await stores.facts.insertFact({
        orgId: a.orgId, entityType: "opportunity", entityId: a.streamId, attribute: fieldId, value, sourceKind: f.sourceKind, sourceRef: `${f.sourceRef}:${fieldId}`,
        actor: others.find(says(f))?.actor ?? actorOf(f), evidence: f.evidence, confidence: f.confidence, observedAt: f.observedAt, validFrom: f.validFrom, lastConfirmedAt: f.observedAt, status: "accepted",
      });
    }
    await stores.facts.upsertFieldState({ entityId: a.streamId, attribute: fieldId, ...resolveAttribute(await stores.facts.factsFor(a.streamId, fieldId)), updatedAt: a.now });
  }
}

/** Point an activity's own `dealId` at another deal. Its value moves; who set it and when stay. */
async function moveActivity(ctx: MutationCtx, edges: EdgeStore, at: EdgeContext, activityId: string, from: string, to: string, mergeId: string): Promise<boolean> {
  const stream = await edges.getStream(activityId);
  if (!stream || stream.orgId !== at.orgId) return false;
  const read = await materialize(edges, activityId, WRITE_FOLD_CAP);
  const field = read?.complete ? read.state.fields.dealId : undefined;
  const winner = winningFact(field?.candidates ?? []);
  if (!field || winner?.value !== from) return false;
  const def = await loadDef(ctx, at.orgId as OrgId, stream.object);
  const fold: FieldFold = { ...field, candidates: field.candidates.map((c) => (c === winner ? { ...c, value: to } : c)) };
  const saved = await save(edges, { ...at, def }, { op: "revert", streamId: activityId, mergeId, fields: [{ fieldId: winner.fieldId, fold }], archived: true });
  return saved.status === "applied";
}

/** Whether a person or research put anything in a deal's plan. Canon makes an empty one by itself when a CRM moves a deal, to keep the state it writes (dealState.ts). */
async function planned(ctx: QueryCtx, play: Doc<"dealPlays">): Promise<boolean> {
  if (play.context || play.whyNow || play.alphaHypothesis || play.alphaPitch || play.windowLabel || play.windowClosesOn || play.research || play.linkedin?.length) return true;
  const rows = await Promise.all((["dealPlayItems", "dealPlaySteps"] as const).map((table) => ctx.db.query(table).withIndex("by_playId", (q) => q.eq("playId", play._id)).first()));
  return rows.some(Boolean) || await ctx.db.query("dealPlayPeople").withIndex("by_playId_and_contactId", (q) => q.eq("playId", play._id)).first() !== null;
}

/** What stands on the CRM's copy that a join can't carry to the other deal, in words. */
async function cannotMove(ctx: QueryCtx, twin: Doc<"deals">, stream: Id<"canonEntities">): Promise<string | null> {
  const { orgId } = twin;
  const by = (table: "commissionLineItems" | "revenueContracts" | "dealOverrides" | "partnerDeals") => ctx.db.query(table).withIndex("by_dealId", (q) => q.eq("dealId", twin._id)).first();
  const found = await Promise.all([
    by("commissionLineItems").then((x) => x && "commissions"),
    by("revenueContracts").then((x) => x && "a contract"),
    by("dealOverrides").then((x) => x && "a commission change"),
    by("partnerDeals").then((x) => x && "a partner"),
    playOf(ctx, orgId, stream).then(async (x) => x && await planned(ctx, x) && "a deal plan"),
    ctx.db.query("dealChats").withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId).eq("streamId", stream)).first().then((x) => x && "a chat"),
    ctx.db.query("recordRows").withIndex("by_orgId_object_parentStreamId_lifecycleStatus", (q) => q.eq("orgId", orgId).eq("object", "lineItem").eq("parentStreamId", stream)).first().then((x) => x && "products"),
    ctx.db.query("observations").withIndex("by_orgId_eventDealId_observedAt", (q) => q.eq("orgId", orgId).eq("body.event.dealId", stream)).first().then((x) => x && "email"),
    ctx.db.query("emailSends").withIndex("by_orgId_onDeal_dealId_state", (q) => q.eq("orgId", orgId).eq("onDeal.dealId", stream)).first().then((x) => x && "email"),
  ]);
  const what = [...new Set(found.filter(Boolean))] as string[];
  return what.length ? new Intl.ListFormat("en-US").format(what) : null;
}

async function moveWork(ctx: MutationCtx, orgId: OrgId, from: { deal: Id<"deals">; stream: string }, to: { deal: Id<"deals">; stream: string }): Promise<JoinUndo["moved"]> {
  const [calls, touchpoints, outcomes, kept, suggestions] = await Promise.all([
    ctx.db.query("callRecordings").withIndex("by_dealId", (q) => q.eq("dealId", from.deal)).take(MOVED_MAX + 1),
    ctx.db.query("touchpoints").withIndex("by_dealId", (q) => q.eq("dealId", from.deal)).take(MOVED_MAX + 1),
    ctx.db.query("winLossRecords").withIndex("by_dealId", (q) => q.eq("dealId", from.deal)).take(MOVED_MAX + 1),
    ctx.db.query("winLossRecords").withIndex("by_dealId", (q) => q.eq("dealId", to.deal)).first(),
    ctx.db.query("callSuggestions").withIndex("by_orgId_and_dealId_and_status", (q) => q.eq("orgId", orgId).eq("dealId", from.stream)).take(MOVED_MAX + 1),
  ]);
  if ([calls, touchpoints, outcomes, suggestions].some((rows) => rows.length > MOVED_MAX)) refuse("The CRM's copy has too much on it to join safely.");
  // One answer per deal to why it was won or lost: the one given here stays.
  const answers = kept ? [] : outcomes;
  for (const row of [...calls, ...touchpoints, ...answers]) await ctx.db.patch(row._id, { dealId: to.deal });
  for (const row of suggestions) await ctx.db.patch(row._id, { dealId: to.stream });
  return { calls: calls.map((r) => r._id), touchpoints: touchpoints.map((r) => r._id), suggestions: suggestions.map((r) => r._id), outcomes: answers.map((r) => r._id) };
}

const columnsOf = (def: ResolvedObjectDef, row: Doc<"deals">, state: FoldState): Record<string, unknown> => {
  const projected = project(def, state);
  const patch = dealRowPatch(def, row, projected);
  if (projected.meta.ownerId?.factId) patch.primaryRepId = projected.values.ownerId ?? undefined;
  return patch;
};

const joinArgs = {
  orgId: v.id("organizations"), userId: v.id("users"), own: v.string(), twin: v.string(), mergeId: v.string(),
  /** Activities that name the CRM's copy in their `dealId`. */
  activityIds: v.array(v.string()),
  /** Joined with others at once: only while nothing but these two could be meant. */
  onlyClear: v.boolean(),
};
type JoinArgs = Infer<ReturnType<typeof v.object<typeof joinArgs>>>;

/** Join one pair in one transaction and keep its undo. */
export const apply = internalMutation({
  args: joinArgs,
  returns: v.null(),
  handler: async (ctx, a) => {
    try {
      await joinDeals(ctx, a);
    } catch (cause) {
      if (cause instanceof MergeError) throw new ConvexError(cause.message);
      throw cause;
    }
    return null;
  },
});

async function joinDeals(ctx: MutationCtx, a: JoinArgs) {
  const { orgId, mergeId } = a;
  const now = Date.now();
  const [own, twin] = [await dealOfStream(ctx, orgId, a.own), await dealOfStream(ctx, orgId, a.twin)];
  if (!own || !twin) throw new MergeError("Deal not found");
  const connected = new Set<string>((await connections(ctx, orgId)).map((c) => c.provider));
  if (!isOwn(own) || !isCrm(twin, connected)) throw new MergeError("One of these deals changed since. Reload the list.");
  const provider = twin.crmProvider as CrmProvider, crmId = twin.crmId!;
  if (a.onlyClear && !(await twinsFor(ctx, own, connected))?.twins.some((t) => t.clear && t.deal._id === twin._id)) throw new MergeError("Another deal could be the match now. Settle this one on its own.");

  const edges = edgeStore(ctx, orgId);
  const stores = dealStores(ctx, edges);
  const claims = fieldClaimStore(ctx, true);
  const def = await dealDef(ctx, orgId);
  const [ownStream, twinStream] = [await dealEntity(ctx, own), await dealEntity(ctx, twin)] as Id<"canonEntities">[];
  if (ownStream === twinStream || ownStream !== a.own || twinStream !== a.twin) throw new MergeError("These are already one deal.");
  const blocked = await cannotMove(ctx, twin, twinStream);
  if (blocked) throw new MergeError(`${crmName[provider]}'s deal has ${blocked} on it in Canon. Take that off first, or keep working on that one.`);
  for (const [deal, streamId] of [[own, ownStream], [twin, twinStream]] as const) {
    if ((await ensureDealStream(stores, { dealId: deal._id, row: deal, orgId, def, streamId, now })).status === "deferred") throw new MergeError("This deal's history is still being moved. Try again in a minute.");
    await seedDealRoles(edges, orgId, streamId, await legacyRolesOf(ctx, deal._id));
  }
  const links = { object: "deal" as const, survivorId: ownStream as string, loserIds: [twinStream as string], seeds: [], activityIds: a.activityIds };
  await checkRepointSize(edges, orgId, links, 0, 400);

  const crm = { provider, ref: `${provider}:${crmId}` };
  const before = await foldOf(stores, own, ownStream);
  const theirs = await foldOf(stores, twin, twinStream);
  const said = await claims.of(orgId, twinStream);
  const { fields, says } = joinFields(def, before, theirs, said, crm);

  // The CRM's copy first: a value one record at a time may hold follows the merge to the deal that stays.
  const person = { orgId, now, actor: { kind: "user" as const, id: a.userId as string } };
  const source = { kind: "user" as const, ref: `user:${a.userId}:merge:${mergeId}` };
  const at = { ...person, source: { kind: "import" as const, ref: source.ref } };
  const row = project(def, theirs);
  fail(await save(edges, { ...person, source, def }, { op: "absorb", streamId: ownStream, mergeId, from: [{
    streamId: twinStream, recordId: twinStream, title: twin.name,
    values: def.fields.filter((f) => !f.system && f.type !== "formula").flatMap((f) => {
      const value = row.values[f.fieldId] ?? null;
      return value === null ? [] : [{ fieldId: f.fieldId, value, sourceKind: row.meta[f.fieldId]?.sourceKind ?? null }];
    }),
  }] }), "Not joined");
  fail(await save(edges, { ...person, source, def }, { op: "merge", streamId: twinStream, into: ownStream }), "Not joined");
  await ctx.db.patch(twinStream, { mergedInto: ownStream });

  const reverted = fields.map((f): RevertedField => ({ fieldId: f.fieldId as RevertedField["fieldId"], fold: f.after }));
  if (reverted.length) fail(await save(edges, { ...at, def }, { op: "revert", streamId: ownStream, mergeId: `join:${mergeId}`, fields: reverted }), "Not joined");
  await settleFacts(ctx, stores, { orgId, streamId: ownStream, from: twinStream, def, fields: reverted, now });
  for (const c of said) await claims.remove(orgId, c.id);
  await putClaims(claims, orgId, ownStream, crm, says, now);

  const touched = await repointEdges(edges, at, links);
  const activityIds: string[] = [];
  for (const id of a.activityIds) if (await moveActivity(ctx, edges, at, id, twinStream, ownStream, `join:${mergeId}`)) activityIds.push(id);
  const moved = await moveWork(ctx, orgId, { deal: twin._id, stream: twinStream }, { deal: own._id, stream: ownStream });

  const state = (await edges.getHotRow(ownStream))!;
  const columns = columnsOf(def, own, state);
  const closedByCrm = winningFact(state.fields.isClosed?.candidates ?? [])?.sourceKind === provider;
  const isClosed = (columns.isClosed as boolean | undefined) ?? own.isClosed;
  await ctx.db.patch(own._id, {
    ...columns, crmId, crmProvider: provider, crmUrl: twin.crmUrl, rawData: twin.rawData, accountId: twin.accountId,
    ...(closedByCrm ? { closedAt: isClosed ? twin.closedAt ?? own.closedAt ?? now : undefined, closing: undefined } : {}),
    // Seen by its CRM now, whatever the last sync stamped, and written in full by the next one.
    lastSyncAt: now, syncHash: undefined, updatedAt: now,
  });
  await ctx.db.patch(twin._id, { archivedAt: now, crmId: undefined, crmProvider: undefined, crmUrl: undefined, accountId: undefined, companyId: undefined, syncHash: undefined, updatedAt: now });

  // What Canon wrote of where the CRM's copy stands stays on it, and is written for the deal that follows the CRM now.
  if (await playOf(ctx, orgId, twinStream)) await queueDealState(ctx, (await ctx.db.get(own._id))!);

  const undo: JoinUndo = {
    version: 1, object: "deal", provider, crmId, crmUrl: twin.crmUrl, dealId: own._id, twinId: twin._id, twinStream, fields,
    claims: said.map(({ id: _id, ...c }) => c), edges: touched, activityIds, moved, own: { closedAt: own.closedAt, closing: own.closing }, twin: { companyId: twin.companyId },
  };
  const json = JSON.stringify(undo);
  if (new TextEncoder().encode(json).length > UNDO_BYTES) throw new MergeError("This deal has too much on it to join safely.");
  await ctx.db.insert("recordMerges", {
    orgId, mergeId, object: "deal", survivorStream: ownStream, survivorId: ownStream, losers: [{ stream: twinStream, recordId: twinStream, title: twin.name }],
    undo: json, mergedBy: a.userId, mergedAt: now,
  });
}

/** Keep what the CRM says of the fields a person holds, by group, where the deal's page shows it. */
async function putClaims(store: ReturnType<typeof fieldClaimStore>, orgId: string, recordId: string, crm: { provider: CrmProvider; ref: string }, says: Record<string, Record<string, FactValue>>, seenAt: number) {
  for (const [field, values] of Object.entries(says)) {
    await store.put(orgId, { recordId, field, provider: crm.provider, ref: crm.ref, value: values[field] ?? null, ...(groupFields("deal", field).length > 1 ? { values } : {}), seenAt });
  }
}

/** The register id a company goes by now: it may have been merged into another since. */
async function companyNow(ctx: QueryCtx, orgId: OrgId, id: string): Promise<string> {
  const gone = await mergedAwayEntity(ctx, orgId, "account", id);
  const survivor = gone && await ctx.db.get(await survivorOf(ctx, gone._id));
  return (survivor && await registerIdOf(ctx, survivor, "account")) || id;
}

/** Undo a join in the caller's transaction (recordMerges.revert): two deals again, each with its own work and values. */
export async function split(ctx: MutationCtx, merge: Doc<"recordMerges">, userId: Id<"users">): Promise<string[]> {
  const { orgId, mergeId } = merge;
  const now = Date.now();
  const u = JSON.parse(merge.undo) as JoinUndo;
  let [own, twin] = [await ctx.db.get(u.dealId), await ctx.db.get(u.twinId)];
  if (!own || !twin) throw new MergeError("Deal not found");
  if (own.crmId !== u.crmId || own.crmProvider !== u.provider) throw new MergeError("This deal follows another CRM deal now.");
  const crm = { provider: u.provider, ref: `${u.provider}:${u.crmId}` };
  // The CRM deleted its deal and the sync archived the joined one: apart, the one from here stands and the CRM's stays gone.
  const goneAt = own.archivedAt === own.crmGoneAt ? own.crmGoneAt : undefined;
  if (goneAt !== undefined) {
    fail(await saveDealLifecycle(ctx, own, "restore", { userId }), "Not undone");
    own = (await ctx.db.get(own._id))!;
  }

  const edges = edgeStore(ctx, orgId);
  const stores = dealStores(ctx, edges);
  const claims = fieldClaimStore(ctx, true);
  const def = await dealDef(ctx, orgId);
  const person = { orgId, now, actor: { kind: "user" as const, id: userId as string } };
  const at = { ...person, source: { kind: "import" as const, ref: `user:${userId}:unmerge:${mergeId}` } };
  const [state, theirs] = [await foldOf(stores, own, merge.survivorStream), await foldOf(stores, twin, u.twinStream)];
  const said = await claims.of(orgId, merge.survivorStream);
  const back = splitFields(def, state, u.fields, theirs, said, crm, mergeId);
  for (const f of [...back.own, ...back.twin]) {
    if (f.fieldId !== "companyId" || !f.fold) continue;
    const winner = winningFact(f.fold.candidates);
    const company = typeof winner?.value === "string" ? await companyNow(ctx, orgId, winner.value) : null;
    if (company && company !== winner!.value) f.fold = { ...f.fold, candidates: f.fold.candidates.map((c) => (c === winner ? { ...c, value: company as FieldValue } : c)) };
  }

  if (back.own.length) fail(await save(edges, { ...at, def }, { op: "revert", streamId: merge.survivorStream, mergeId, fields: back.own, archived: true }), "Not undone");
  fail(await save(edges, { ...person, source: { kind: "user", ref: at.source.ref }, def }, { op: "unmerge", streamId: u.twinStream }), "Not undone");
  await ctx.db.patch(u.twinStream, { mergedInto: undefined });
  if (back.twin.length) fail(await save(edges, { ...at, def }, { op: "revert", streamId: u.twinStream, mergeId, fields: back.twin }), "Not undone");
  await settleFacts(ctx, stores, { orgId, streamId: merge.survivorStream, from: u.twinStream, def, fields: back.own, now });
  await settleFacts(ctx, stores, { orgId, streamId: u.twinStream, from: merge.survivorStream, def, fields: back.twin, now });
  for (const c of said) if (c.ref === crm.ref) await claims.remove(orgId, c.id);
  const was = Object.fromEntries(u.claims.map((c) => [c.field, { ...claimValues(c) }]));
  for (const [field, values] of Object.entries(back.says)) was[field] = { ...was[field], ...values };
  await putClaims(claims, orgId, u.twinStream, crm, was, now);

  const kept = [...back.kept, ...await restoreEdges(edges, at, u.edges)];
  for (const id of u.activityIds) if (!(await moveActivity(ctx, edges, at, id, merge.survivorStream, u.twinStream, mergeId))) kept.push(`link:${id}`);
  for (const id of [...u.moved.calls, ...u.moved.touchpoints, ...u.moved.outcomes]) {
    if ((await ctx.db.get(id))?.dealId === own._id) await ctx.db.patch(id, { dealId: twin._id });
  }
  for (const id of u.moved.suggestions) if ((await ctx.db.get(id))?.dealId === merge.survivorStream) await ctx.db.patch(id, { dealId: u.twinStream });

  const ownState = (await edges.getHotRow(merge.survivorStream))!, twinState = (await edges.getHotRow(u.twinStream))!;
  const ownColumns = columnsOf(def, own, ownState), twinColumns = columnsOf(def, twin, twinState);
  const closedOf = (columns: Record<string, unknown>, deal: Doc<"deals">, closedAt: number | undefined) => ((columns.isClosed ?? deal.isClosed) ? closedAt ?? now : undefined);
  const sameClose = (ownColumns.isClosed ?? own.isClosed) === own.isClosed;
  await ctx.db.patch(own._id, {
    ...ownColumns, crmId: undefined, crmProvider: undefined, crmUrl: undefined, rawData: undefined, accountId: undefined, syncHash: undefined, crmGoneAt: undefined, updatedAt: now,
    closedAt: closedOf(ownColumns, own, u.own.closedAt ?? (sameClose ? own.closedAt : undefined)), ...(sameClose ? {} : { closing: u.own.closing }),
  });
  await ctx.db.patch(twin._id, {
    // Its company came with the CRM's account: linked again with it when the CRM moved it since (crmCompanies.linkDeals).
    companyId: u.twin.companyId && await companyNow(ctx, orgId, u.twin.companyId),
    ...twinColumns, archivedAt: undefined, crmId: u.crmId, crmProvider: u.provider, crmUrl: own.crmUrl ?? u.crmUrl, rawData: own.rawData, accountId: own.accountId,
    closedAt: closedOf(twinColumns, twin, own.closedAt), syncHash: undefined, lastSyncAt: now, updatedAt: now,
  });
  twin = (await ctx.db.get(twin._id))!;
  if (goneAt !== undefined) {
    fail(await saveDealLifecycle(ctx, twin, "delete", { provider: u.provider, crmId: u.crmId }), "Not undone");
    await ctx.db.patch(twin._id, { crmGoneAt: (await ctx.db.get(twin._id))?.archivedAt });
  }
  return kept;
}

/** Why a role may not join deals or undo a join (recordMerges.ts), or null: both change every field of one and archive or restore the other. */
export function joinRefusal(who: { role: string; capabilities?: readonly string[] }, access: ActionCaller["access"]): string | null {
  if (!maySettle(who)) return "Only admins and managers can join deals";
  if (lockedFields(access, "deal").length) return "Joining needs every field visible and editable for your role; ask an admin";
  return may(access, "deal", "edit") && may(access, "deal", "delete") ? null : "Your role cannot join these deals";
}

/** Whether the caller sees every deal `ids` name: one they cannot see reads as missing (CP14). */
export const seen = internalQuery({
  args: { ids: v.array(v.string()) },
  returns: v.boolean(),
  handler: async (ctx, { ids }) => {
    const user = await getCurrentUser(ctx);
    if (!user) return false;
    const access = await accessFor(ctx, user);
    const deals = await Promise.all(ids.map((id) => dealOfStream(ctx, user.orgId, id)));
    return deals.every((d) => d !== null && dealVisible(access, d));
  },
});

const pairs = v.array(v.object({ own: v.string(), twin: v.string() }));

/** Make each pair one deal. `onlyClear`, and always with more than one pair, leaves a pair alone when anything else could be meant by now. What could not be joined comes back with why. */
export const join = action({
  args: { pairs, onlyClear: v.optional(v.boolean()) },
  handler: async (ctx, a): Promise<{ joined: Array<{ own: string; mergeId: string }>; failed: Array<{ own: string; reason: string }> }> => {
    const caller = await requireCaller(ctx);
    const refusal = joinRefusal(caller, caller.access);
    if (refusal) throw new ConvexError(refusal);
    if (!a.pairs.length || a.pairs.length > JOIN_MAX) throw new ConvexError(`Join 1 to ${JOIN_MAX} deals at a time`);
    const out: { joined: Array<{ own: string; mergeId: string }>; failed: Array<{ own: string; reason: string }> } = { joined: [], failed: [] };
    const orgId = caller.orgId as OrgId;
    // An activity saved a moment ago is found below only once the record service has it.
    await waitForProjector(ctx, clientFor(ctx), orgId);
    for (const { own, twin } of a.pairs) {
      try {
        if (!(await ctx.runQuery(internal.dealTwins.seen, { ids: [own, twin] }))) throw new ConvexError("Deal not found");
        const there = await linkedActivities(clientFor(ctx), orgId, { field: "dealId", id: twin });
        if (there.truncated) throw new ConvexError("The CRM's copy has too many activities to join safely.");
        const mergeId = crypto.randomUUID();
        await ctx.runMutation(internal.dealTwins.apply, { orgId, userId: caller.userId as Id<"users">, own, twin, mergeId, activityIds: there.activities.map((x) => x.id), onlyClear: a.onlyClear === true || a.pairs.length > 1 });
        out.joined.push({ own, mergeId });
      } catch (cause) {
        if (!(cause instanceof ConvexError)) throw cause;
        out.failed.push({ own, reason: String(cause.data) });
      }
    }
    if (out.joined.length) await ctx.scheduler.runAfter(0, internal.dealTwins.count, { orgId });
    return out;
  },
});

/** Two deals someone looked at and says are different: never offered again, whatever a later sync brings. */
export const dismiss = action({
  args: { pairs },
  handler: async (ctx, a): Promise<null> => {
    const caller = await requireCaller(ctx);
    if (!maySettle(caller)) throw new ConvexError("Only admins and managers can say deals are different");
    if (!a.pairs.length || a.pairs.length > JOIN_MAX) throw new ConvexError(`Name 1 to ${JOIN_MAX} pairs`);
    if (!(await ctx.runQuery(internal.dealTwins.seen, { ids: [...new Set(a.pairs.flatMap((p) => [p.own, p.twin]))] }))) throw new ConvexError("Deal not found");
    const orgId = caller.orgId as OrgId;
    for (const p of a.pairs) await ctx.runMutation(internal.duplicates.record, { orgId, userId: caller.userId as Id<"users">, object: "deal", ids: [p.own, p.twin] });
    await ctx.scheduler.runAfter(0, internal.dealTwins.count, { orgId });
    return null;
  },
});
