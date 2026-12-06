/**
 * Native CRM records (accounts/contacts), proxied to the WS1 record service
 * via convex/lib/recordClient.ts and always scoped to the caller's orgId.
 *
 * While RECORD_SERVICE_URL is unset the client runs its fake over the
 * `fakeRecord*` tables below, so dev edits persist across reloads.
 */
import { can, refusal } from "./lib/capabilities";
import { ConvexError, v, type Infer } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { action, internalAction, internalMutation, internalQuery, type ActionCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser } from "./lib";
import { accessFor } from "./permissions";
import { permissionOf, refuseLockedWrite, requireRowAccess, type Access, type RecordOp } from "./lib/access";
import { mergedAwayMessage } from "./lib/mergedAway";

export { requireRowAccess };
import { scopedRecordClient } from "./lib/scopedRecordClient";
import { peopleFilterClient } from "./lib/peopleFilterClient";
import { EditConflictError, editPartyRecord, foundEmailEdit, isLedgerEditField, PROMOTION_REQUIRED, registerTakes, resubmitSplitting, versionConflict, type RecordAccountSnapshot, type RegisterEmailStatus, type RegisterRead, type RowOutcome, type RecordContactSnapshot, type RecordEditPorts, type RecordPatch } from "./lib/canon/partyLedger";
import { partyFieldValue as fieldValue } from "./lib/objects/validators";
import { HANDOVER_CONTRACT, isHandedOver } from "./lib/objects/registerKept";
import { TREG_PHONE_ENDPOINT } from "./lib/phoneFinder";
import { paidLookupReservationId, reservePhoneLookupSpend, reservePaidEmailLookupSpend, settlePaidLookupSpend, type PhoneLookupReservation } from "./lib/spendLimits";
import { TregRefusal } from "./lib/treg";
import { EmailLookupLimit, findWorkEmail, type FoundEmail } from "./lib/providers/emailFind";
import { findPhone as findPhoneOn } from "./lib/providers/phoneFind";
import { meter, resolveFor } from "./lib/providers/meter";
import { EMAIL_LOOKUPS_PER_DAY, ProviderUnavailable } from "./lib/providers/registry";
import { filterValidator } from "./lib/scopeValidators";
import { foldFitChart, type AccountsChart } from "./lib/chartBins";
import { parseQuery } from "../modules/kernel/icpQuery";
import { accountCriteria } from "./lib/icpCriteria";
import { insertProviderCall, paidLookupHits, phoneCallsToday } from "./lib/providerCallUsage";
import { TREG_EMAIL_ENDPOINT } from "./lib/emailFinder";
import {
  accountIdFor,
  normalizeDomain,
  accountNamesFor,
  applyPatch,
  atLeastVersion,
  recordClient,
  scoreFakeAccounts,
  type FakeObjectSource,
  type FakeRecordStore,
  type RecordClient,
} from "./lib/recordClient";
import type {
  AccountRow,
  IcpGate,
  AccountsListResponse,
  ContactRow,
  ContactsListResponse,
  EditRequest,
  EditResponse,
  FieldHistoryRow,
  GetResponse,
  UpsertResponse,
} from "./lib/recordContract";
import { EDITABLE_ACCOUNT_FIELDS, EDITABLE_CONTACT_FIELDS, editRequestKey, reusedEditKeyMessage } from "./lib/recordContract";
import { BULK_MAX } from "./lib/objects/views";
import { upsertAccount, upsertContact } from "./lib/objects/createArgs";
import { admitRegisterIds } from "./lib/recordReferences";
import { icpGateValidator, icpVersionWeightsValidator } from "./lib/scoreHistory";
import { ACTIVITY_OBJECT } from "../modules/kernel/reportLanguage";
import type { ActivityReportContext } from "./moduleActivities";

// ───────────────────────────── Fake store (Convex tables) ─────────────────────────────

/** Accounts per page; the action-side store pages through the whole workspace (10k+ for TAM seeds). */
const FAKE_ACCOUNT_PAGE = 2000;
/** Stop paging here: past it the fake is the wrong tool and the record service should be used. */
const FAKE_ACCOUNT_MAX = 50_000;
/** A fake rescore commits all rows and its version together; larger workspaces need the record service. */
const FAKE_RESCORE_MAX = 2000;

export const fakeRescore = internalMutation({
  args: { ws: v.string(), weights: icpVersionWeightsValidator, version: v.optional(v.number()), gates: v.array(icpGateValidator) },
  handler: async (ctx, { ws, weights, version, gates }): Promise<{ rescored: number; gates: IcpGate[] }> => {
    const meta = await ctx.db.query("fakeRecordKeys").withIndex("by_ws_key", (q) => q.eq("ws", ws).eq("key", "__fitVersion")).unique();
    const accepted = meta?.response.version as number | undefined;
    if (accepted !== undefined) {
      if (version === undefined || version < accepted) throw new ConvexError("stale ICP version");
      if (version === accepted) return { rescored: 0, gates: meta?.response.gates ?? [] };
    }
    const rows = await ctx.db.query("fakeRecordAccounts").withIndex("by_ws_recordId", (q) => q.eq("ws", ws)).take(FAKE_RESCORE_MAX + 1);
    const contacts = await ctx.db.query("fakeRecordContacts").withIndex("by_ws_recordId", (q) => q.eq("ws", ws)).take(FAKE_RESCORE_MAX + 1);
    if (rows.length > FAKE_RESCORE_MAX || contacts.length > FAKE_RESCORE_MAX) throw new ConvexError("Use the record service to rescore this workspace");
    const scored = scoreFakeAccounts(rows.map((r) => r.row as AccountRow), contacts.map((r) => r.row as ContactRow), weights, gates);
    for (let i = 0; i < rows.length; i++) await ctx.db.patch(rows[i]._id, { row: scored[i] });
    const response = { ...(version === undefined ? {} : { version }), gates };
    if (meta) await ctx.db.patch(meta._id, { response });
    else await ctx.db.insert("fakeRecordKeys", { ws, key: "__fitVersion", response });
    return { rescored: rows.length, gates };
  },
});

export const fakeAccountsPage = internalQuery({
  args: { ws: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("fakeRecordAccounts")
      .withIndex("by_ws_recordId", (q) => q.eq("ws", args.ws))
      .paginate(args.paginationOpts);
    return { ...page, page: page.page.map((d) => d.row as AccountRow) };
  },
});

async function fakeAllAccounts(ctx: ActionCtx, ws: string): Promise<AccountRow[]> {
  const rows: AccountRow[] = [];
  let cursor: string | null = null;
  for (;;) {
    const result: { page: AccountRow[]; isDone: boolean; continueCursor: string } = await ctx.runQuery(
      internal.records.fakeAccountsPage,
      { ws, paginationOpts: { numItems: FAKE_ACCOUNT_PAGE, cursor } },
    );
    rows.push(...result.page);
    if (result.isDone || rows.length >= FAKE_ACCOUNT_MAX) return rows;
    cursor = result.continueCursor;
  }
}

export const fakeGetAccounts = internalQuery({
  args: { ws: v.string(), ids: v.array(v.string()) },
  handler: async (ctx, args): Promise<AccountRow[]> => {
    const out: AccountRow[] = [];
    for (const id of args.ids) {
      const doc = await ctx.db
        .query("fakeRecordAccounts")
        .withIndex("by_ws_recordId", (q) => q.eq("ws", args.ws).eq("recordId", id))
        .first();
      if (doc) out.push(doc.row as AccountRow);
    }
    return out;
  },
});

export const fakeGetContact = internalQuery({
  args: { ws: v.string(), id: v.string() },
  handler: async (ctx, args): Promise<ContactRow | null> => {
    const doc = await ctx.db
      .query("fakeRecordContacts")
      .withIndex("by_ws_recordId", (q) => q.eq("ws", args.ws).eq("recordId", args.id))
      .first();
    return doc ? (doc.row as ContactRow) : null;
  },
});

export const fakeContacts = internalQuery({
  args: { ws: v.string(), accountId: v.optional(v.string()) },
  handler: async (ctx, args): Promise<ContactRow[]> => {
    const docs = args.accountId
      ? await ctx.db
          .query("fakeRecordContacts")
          .withIndex("by_ws_accountId", (q) => q.eq("ws", args.ws).eq("accountId", args.accountId!))
          .take(500)
      : await ctx.db
          .query("fakeRecordContacts")
          .withIndex("by_ws_recordId", (q) => q.eq("ws", args.ws))
          .take(2000);
    return docs.map((d) => d.row as ContactRow);
  },
});

export const fakeHistory = internalQuery({
  args: { ws: v.string(), recordId: v.string() },
  handler: async (ctx, args): Promise<FieldHistoryRow[]> => {
    const docs = await ctx.db
      .query("fakeRecordHistory")
      .withIndex("by_ws_recordId", (q) => q.eq("ws", args.ws).eq("recordId", args.recordId))
      .order("desc")
      .take(200);
    return docs.map((d) => d.entry as FieldHistoryRow);
  },
});

export const fakePutAccounts = internalMutation({
  args: { ws: v.string(), rows: v.array(v.any()) },
  handler: async (ctx, args) => {
    for (const row of args.rows as AccountRow[]) {
      const existing = await ctx.db
        .query("fakeRecordAccounts")
        .withIndex("by_ws_recordId", (q) => q.eq("ws", args.ws).eq("recordId", row.id))
        .first();
      if (existing) await ctx.db.patch(existing._id, { row });
      else await ctx.db.insert("fakeRecordAccounts", { ws: args.ws, recordId: row.id, row });
    }
  },
});

export const fakePutContacts = internalMutation({
  args: { ws: v.string(), rows: v.array(v.any()) },
  handler: async (ctx, args) => {
    for (const row of args.rows as ContactRow[]) {
      const existing = await ctx.db
        .query("fakeRecordContacts")
        .withIndex("by_ws_recordId", (q) => q.eq("ws", args.ws).eq("recordId", row.id))
        .first();
      if (existing) await ctx.db.patch(existing._id, { row, accountId: row.accountId });
      else await ctx.db.insert("fakeRecordContacts", { ws: args.ws, recordId: row.id, accountId: row.accountId, row });
    }
  },
});

export const fakeEdit = internalMutation({
  args: { ws: v.string(), req: v.any(), now: v.number() },
  handler: async (ctx, args) => {
    const req = args.req as EditRequest;
    const request = editRequestKey(req);
    const seen = await ctx.db
      .query("fakeRecordKeys")
      .withIndex("by_ws_key", (q) => q.eq("ws", args.ws).eq("key", `edit:${req.idempotencyKey}`))
      .first();
    if (seen) {
      // The request is kept beside the answer; keys stored before it was have none and answer as before.
      const { request: stored, ...response } = seen.response as EditResponse & { request?: string };
      if (stored !== undefined && stored !== request) throw new ConvexError(reusedEditKeyMessage(req.idempotencyKey));
      return response;
    }
    const doc =
      req.object === "account"
        ? await ctx.db
            .query("fakeRecordAccounts")
            .withIndex("by_ws_recordId", (q) => q.eq("ws", args.ws).eq("recordId", req.id))
            .first()
        : await ctx.db
            .query("fakeRecordContacts")
            .withIndex("by_ws_recordId", (q) => q.eq("ws", args.ws).eq("recordId", req.id))
            .first();
    if (!doc) throw new ConvexError(`${req.object} ${req.id} not found`);
    let result;
    try {
      result = applyPatch(req.object, req.id, doc.row, req.patch, req.actorId, args.now);
    } catch (error) {
      throw new ConvexError(error instanceof Error ? error.message : "Invalid edit");
    }
    await ctx.db.patch(doc._id, { row: result.row });
    for (const entry of result.history) {
      await ctx.db.insert("fakeRecordHistory", { ws: args.ws, recordId: req.id, entry });
    }
    // The workspace's commit clock: mutations on it serialize, so readings order edits as they were applied.
    const clock = await ctx.db
      .query("fakeRecordKeys")
      .withIndex("by_ws_key", (q) => q.eq("ws", args.ws).eq("key", "__editClock"))
      .first();
    const at = Math.max(args.now, ((clock?.response as { at?: number } | undefined)?.at ?? 0) + 1);
    if (clock) await ctx.db.patch(clock._id, { response: { at } });
    else await ctx.db.insert("fakeRecordKeys", { ws: args.ws, key: "__editClock", response: { at } });
    const response: EditResponse = { version: result.version, at };
    await ctx.db.insert("fakeRecordKeys", { ws: args.ws, key: `edit:${req.idempotencyKey}`, response: { ...response, request } });
    return response;
  },
});

export const fakeSeenKey = internalQuery({
  args: { ws: v.string(), key: v.string() },
  handler: async (ctx, args) => {
    const doc = await ctx.db
      .query("fakeRecordKeys")
      .withIndex("by_ws_key", (q) => q.eq("ws", args.ws).eq("key", args.key))
      .first();
    return (doc?.response as UpsertResponse | undefined) ?? null;
  },
});

export const fakeRememberKey = internalMutation({
  args: { ws: v.string(), key: v.string(), response: v.any() },
  handler: async (ctx, args) => {
    await ctx.db.insert("fakeRecordKeys", { ws: args.ws, key: args.key, response: args.response });
  },
});

export const fakeProvision = internalMutation({
  args: { ws: v.string() },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("fakeRecordKeys")
      .withIndex("by_ws_key", (q) => q.eq("ws", args.ws).eq("key", "__provisioned"))
      .first();
    if (existing) return false;
    await ctx.db.insert("fakeRecordKeys", { ws: args.ws, key: "__provisioned", response: { at: Date.now() } });
    return true;
  },
});

const PUT_CHUNK = 200;

export function convexFakeStore(ctx: ActionCtx): FakeRecordStore {
  return {
    rescore: (ws, icp, version, gates) => ctx.runMutation(internal.records.fakeRescore, {
      ws, weights: { base: icp.base ?? 0, industries: icp.industries ?? {}, countries: icp.countries ?? {}, employeeBands: icp.employeeBands ?? [] },
      ...(version === undefined ? {} : { version }), gates: gates ?? [],
    }),
    provision: (ws) => ctx.runMutation(internal.records.fakeProvision, { ws }),
    allAccounts: (ws) => fakeAllAccounts(ctx, ws),
    async getAccount(ws, id) {
      const rows = await ctx.runQuery(internal.records.fakeGetAccounts, { ws, ids: [id] });
      return rows[0] ?? null;
    },
    async getAccountsByIds(ws, ids) {
      const out = new Map<string, AccountRow>();
      for (let i = 0; i < ids.length; i += PUT_CHUNK) {
        const rows = await ctx.runQuery(internal.records.fakeGetAccounts, { ws, ids: ids.slice(i, i + PUT_CHUNK) });
        for (const row of rows) out.set(row.id, row);
      }
      return out;
    },
    allContacts: (ws) => ctx.runQuery(internal.records.fakeContacts, { ws }),
    getContact: (ws, id) => ctx.runQuery(internal.records.fakeGetContact, { ws, id }),
    contactsFor: (ws, accountId) => ctx.runQuery(internal.records.fakeContacts, { ws, accountId }),
    history: (ws, id) => ctx.runQuery(internal.records.fakeHistory, { ws, recordId: id }),
    async putAccounts(ws, rows) {
      for (let i = 0; i < rows.length; i += PUT_CHUNK) {
        await ctx.runMutation(internal.records.fakePutAccounts, { ws, rows: rows.slice(i, i + PUT_CHUNK) });
      }
    },
    async putContacts(ws, rows) {
      for (let i = 0; i < rows.length; i += PUT_CHUNK) {
        await ctx.runMutation(internal.records.fakePutContacts, { ws, rows: rows.slice(i, i + PUT_CHUNK) });
      }
    },
    edit: (ws, req, now) => ctx.runMutation(internal.records.fakeEdit, { ws, req, now }),
    seenKey: (ws, key) => ctx.runQuery(internal.records.fakeSeenKey, { ws, key }),
    rememberKey: (ws, key, response) => ctx.runMutation(internal.records.fakeRememberKey, { ws, key, response }).then(() => undefined),
  };
}

/** Hot rows read per page, and the most the fake lists: past it, run the record service. */
const FAKE_OBJECT_PAGE = 500;
const FAKE_OBJECT_MAX = 20_000;

/**
 * The fake's view of ledger objects: every hot row of the org, re-projected
 * with the org's current definitions (convex/objects.ts fakeObjectRows). A
 * record with no hot row (an `onDemand` import nobody has opened or saved)
 * is not listed, which the record service's projection would list.
 */
export function convexFakeObjectSource(ctx: ActionCtx): FakeObjectSource {
  return {
    async rows(ws, objects) {
      const out: FakeObjectRows = { rows: [], defs: [], heads: {} };
      let cursor: string | null = null;
      for (;;) {
        const page: FakeObjectRows & { isDone: boolean; continueCursor: string } = await ctx.runQuery(internal.objects.fakeObjectRows, {
          ws, objects: objects ? [...objects] : null, paginationOpts: { numItems: FAKE_OBJECT_PAGE, cursor },
        });
        if (cursor === null) Object.assign(out, { defs: page.defs, heads: page.heads });
        out.rows.push(...page.rows);
        if (page.isDone || out.rows.length >= FAKE_OBJECT_MAX) return out;
        cursor = page.continueCursor;
      }
    },
  };
}
type FakeObjectRows = Awaited<ReturnType<FakeObjectSource["rows"]>>;

export function clientFor(ctx: ActionCtx): RecordClient {
  return recordClient({ store: convexFakeStore(ctx), objects: convexFakeObjectSource(ctx) });
}

// ───────────────────────────── Caller scope ─────────────────────────────

/**
 * The caller of an action, with their access (CP14, convex/permissions.ts
 * accessFor): every record read an action serves is narrowed by it.
 */
export type ActionCaller = { orgId: string; userId: string; name: Doc<"users">["name"]; role: Doc<"users">["role"]; capabilities?: readonly string[]; access: Access };

/** The signed-in caller as an action sees them (callerContext), read in the caller's query. */
export async function callerOf(ctx: QueryCtx): Promise<ActionCaller | null> {
  const user = await getCurrentUser(ctx);
  if (!user) return null;
  return { orgId: user.orgId as string, userId: user._id as string, name: user.name, role: user.role, ...(user.capabilities ? { capabilities: user.capabilities } : {}), access: await accessFor(ctx, user) };
}

export const callerContext = internalQuery({
  args: {},
  handler: (ctx): Promise<ActionCaller | null> => callerOf(ctx),
});

/**
 * The caller of an action. During an admin's "view as" preview an action is
 * refused unless it declares itself a read (`read: true`), so a preview is
 * read-only by construction: a new action that sends, writes or spends is
 * blocked without anyone having to remember to check (CP14).
 */
export async function requireCaller(ctx: ActionCtx, opts: { read?: boolean } = {}): Promise<ActionCaller> {
  return admitCaller(await ctx.runQuery(internal.records.callerContext, {}), opts);
}

/** requireCaller's refusals of a caller read some other way (objects.writeTarget): signed out, or a preview that writes. */
export function admitCaller(caller: ActionCaller | null, opts: { read?: boolean } = {}): ActionCaller {
  if (!caller) throw new ConvexError("Not authenticated");
  if (caller.access.preview && !opts.read) throw new ConvexError(`You are viewing as ${caller.access.preview.asName}: changes are off until you exit the preview`);
  return caller;
}

/**
 * The record client every read a caller makes goes through (CP14): the same
 * client as `clientFor`, with the caller's visibility and field rules on every
 * read that returns records (lib/scopedRecordClient.ts). A caller with full
 * access gets `clientFor` unchanged. Writes are not scoped here: each writer
 * checks `may` and the row first.
 */
export function callerClient(ctx: ActionCtx, caller: { orgId: string; access: Access }): RecordClient {
  return principalClient(ctx, caller.orgId, [caller.access]);
}

/**
 * The record client an agent run reads through (CP14): scoped to every one of
 * its principals (lib/access.ts agentPrincipals, their access from
 * permissions.principalAccess), so it returns no record any of them could not
 * see. A run has no signed-in caller, so the deal scope is computed from the
 * accesses given, never from the action's identity.
 */
export function principalClient(ctx: ActionCtx, orgId: string, accesses: readonly Access[]): RecordClient {
  const base = clientFor(ctx);
  const activityClient: RecordClient = {
    ...base,
    async aggregate(ws, object, req) {
      if (object !== ACTIVITY_OBJECT) return base.aggregate(ws, object, req);
      if (ws !== orgId) throw new ConvexError("An activity report must read its principals' workspace.");
      const args = { orgId: orgId as Id<"organizations">, accesses: [...accesses] };
      const before: ActivityReportContext = await ctx.runQuery(internal.moduleActivities.reportContext, args);
      const syncing = () => { throw new ConvexError({ projectionSyncing: true, message: "Activity report projections are syncing or unavailable. Try again shortly." }); };
      if (!before.ready) syncing();
      const ledger = { ...req };
      delete ledger.moduleActivities;
      const result = await base.aggregate(ws, object, { ...ledger, ...(before.sources.length ? { moduleActivities: before.sources } : {}) });
      const after: ActivityReportContext = await ctx.runQuery(internal.moduleActivities.reportContext, args);
      if (!after.ready || before.fence !== after.fence) syncing();
      return result;
    },
  };
  const scoped = scopedRecordClient(activityClient, accesses, () =>
    ctx.runQuery(internal.permissions.dealScopeOf, { orgId: orgId as Id<"organizations">, accesses: [...accesses] }), async () => {
      const snapshot = await ctx.runQuery(internal.ledgerFeed.heads, { org: orgId });
      if (!snapshot) throw new ConvexError("Workspace definitions unavailable");
      return snapshot.defs;
    });
  return peopleFilterClient(scoped, accesses, (streams) =>
    ctx.runQuery(internal.dealCommittee.filterMemberIds, { orgId: orgId as Id<"organizations">, streams, accesses: [...accesses] }));
}

// ───────────────────────────── Public actions ─────────────────────────────

export const list = action({
  args: {
    filter: v.optional(filterValidator),
    sort: v.optional(
      v.object({
        field: v.union(v.literal("fit"), v.literal("name"), v.literal("employees"), v.literal("updatedAt")),
        dir: v.union(v.literal("asc"), v.literal("desc")),
      }),
    ),
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
    // Query lines (modules/kernel/icpQuery.ts) every listed company must pass: a territory and the lines above it.
    lines: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args): Promise<AccountsListResponse> => {
    const caller = await requireCaller(ctx, { read: true });
    const { lines, ...rest } = args;
    if ((lines?.length ?? 0) > 8) throw new ConvexError("Filter by at most 8 query lines.");
    const criteria = (lines ?? []).map(lineCriteria);
    return callerClient(ctx, caller).list(caller.orgId, { ...rest, ...(criteria.length ? { filter: { ...rest.filter, criteria } } : {}), limit: Math.min(args.limit ?? 50, 200) });
  },
});

/**
 * The accounts list's chart over every account its filters match, not only the loaded page: fit across, size up,
 * counted by the record service in one query (account facets by `fitChart`) and folded into bubbles (lib/chartBins.ts).
 */
export const chart = action({
  args: {
    filter: v.optional(filterValidator),
    lines: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args): Promise<AccountsChart> => {
    const caller = await requireCaller(ctx, { read: true });
    if ((args.lines?.length ?? 0) > 8) throw new ConvexError("Filter by at most 8 query lines.");
    const criteria = (args.lines ?? []).map(lineCriteria);
    const filter = { ...args.filter, ...(criteria.length ? { criteria } : {}) };
    // 10 fit bands × 9 size keys × 4 statuses is at most 360 groups.
    const result = await callerClient(ctx, caller).facets(caller.orgId, { filter, groupBy: "fitChart", limit: 1000 });
    return foldFitChart(result.groups, result.total);
  },
});

/** A query line as company criteria, or a refusal that says what in it doesn't read. Companies only: no AI fields or people. */
function lineCriteria(line: string) {
  const { query, errors } = parseQuery(line.slice(0, 2000), "segment");
  if (errors.length) throw new ConvexError(`"${line.slice(0, 80)}": ${errors[0]}`);
  if (query.has.length || query.clauses.some((c) => c.key === "field")) throw new ConvexError(`"${line.slice(0, 80)}": filter companies by company keys only`);
  const { custom: _custom, ...criteria } = accountCriteria(query.clauses);
  return criteria;
}

export const listContacts = action({
  args: {
    accountId: v.optional(v.string()),
    q: v.optional(v.string()),
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<ContactsListResponse & { accountNames: Record<string, string> }> => {
    const caller = await requireCaller(ctx, { read: true });
    const client = callerClient(ctx, caller);
    const page = await client.listContacts(caller.orgId, {
      filter: { accountId: args.accountId, q: args.q },
      cursor: args.cursor,
      limit: Math.min(args.limit ?? 50, 200),
    });
    // Resolve employer names for the visible page only.
    const accountNames = await accountNamesFor(client, caller.orgId, page.rows.map((r) => r.accountId));
    return { ...page, accountNames };
  },
});

export const get = action({
  args: { id: v.string() },
  handler: async (ctx, args): Promise<GetResponse | null> => {
    const caller = await requireCaller(ctx, { read: true });
    // A company the caller's role does not see reads as missing; its people are those they see (CP14).
    return callerClient(ctx, caller).get(caller.orgId, args.id);
  },
});

export const count = action({
  args: { filter: filterValidator },
  handler: async (ctx, args): Promise<{ total: number }> => {
    const caller = await requireCaller(ctx, { read: true });
    return callerClient(ctx, caller).countSegment(caller.orgId, args.filter);
  },
});

/** Records one `upsert` call may add. */
export const UPSERT_MAX = 100;

/**
 * Add accounts (keyed by domain) or contacts (deduplicated by the record
 * service) to the register as unworked rows, like a population job does.
 * Fill-only: a row that already exists keeps its values and only gains the
 * ones it lacks; change values with `edit`, which goes through the ledger.
 */
export const upsert = action({
  args: {
    object: v.union(v.literal("account"), v.literal("contact")),
    accounts: v.optional(v.array(upsertAccount)),
    contacts: v.optional(v.array(upsertContact)),
    idempotencyKey: v.string(),
  },
  handler: async (ctx, args): Promise<UpsertResponse> => {
    const caller = await requireCaller(ctx);
    requireRowAccess(caller.access, args.object, "create", null);
    const records = args.object === "account" ? args.accounts : args.contacts;
    if (!records?.length) throw new ConvexError(`Pass at least one ${args.object} in ${args.object}s`);
    if (records.length > UPSERT_MAX) throw new ConvexError(`Add at most ${UPSERT_MAX} records at a time`);
    const client = clientFor(ctx);
    // An upsert fills the gaps of a record that already exists, which is an edit (CP14). A role that may not edit the
    // object, or sees only some of its records, adds only new ones: a company is matched by its domain, as the
    // service keys it; a person is matched by the service in ways only it can answer, so such a role adds people one
    // by one from the People page instead.
    // A field the caller's role may not change is not supplied by them either (CP14).
    for (const r of records) refuseLockedWrite(caller.access, args.object, Object.keys(r).map((k) => k === "accountDomain" ? "accountId" : k));
    const p = permissionOf(caller.access, args.object);
    if (!p.edit || p.visibility !== "all") {
      if (args.object === "contact") throw new ConvexError("Your role adds people from the People page, not by import");
      const existing = await Promise.all(args.accounts!.map((a) => client.get(caller.orgId, accountIdFor(a.domain))));
      const taken = args.accounts!.filter((_, i) => existing[i] !== null).map((a) => a.domain);
      if (taken.length) throw new ConvexError(`Already in the workspace: ${taken.slice(0, 5).join(", ")}. Your role adds new companies only.`);
    }
    const contacts = args.contacts?.map((contact) => ({ ...contact }));
    if (args.object === "contact") {
      const scoped = callerClient(ctx, caller);
      for (const contact of contacts!) {
        // Resolve domains through the same scoped register used to admit lookup writes.
        const accountId = contact.accountId ?? (contact.accountDomain
          ? (await scoped.listRegister(caller.orgId, "account", { filter: [{ field: "domain", op: "eq", value: normalizeDomain(contact.accountDomain) }], limit: 1 })).rows[0]?.id
          : undefined);
        const admitted = accountId ? await admitRegisterIds(scoped, caller.orgId, { accountId }) : [];
        if (!accountId || !admitted.includes(accountId)) throw new ConvexError("Company must name a record you can see");
        contact.accountId = accountId;
      }
    }
    // The record service replays the key; the claim refuses it sent again with other records.
    await ctx.runMutation(internal.apiIdempotency.claim, { key: args.idempotencyKey, request: { op: "records.upsert", object: args.object, records } });
    const body = { source: "api", idempotencyKey: `api:${caller.userId}:${args.idempotencyKey}`, fill: "missing" as const };
    return args.object === "account"
      ? client.upsertAccounts(caller.orgId, { ...body, records: args.accounts! })
      : client.upsertContacts(caller.orgId, { ...body, records: contacts! });
  },
});

export const edit = action({
  args: {
    object: v.union(v.literal("account"), v.literal("contact")),
    id: v.string(),
    patch: v.record(v.string(), fieldValue),
    idempotencyKey: v.string(),
    /** The version the record must be at, 0 for one with no stream yet: else a `version_conflict` error and nothing is written. */
    expectedVersion: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ version: number }> => {
    const caller = await requireCaller(ctx);
    const result = await editPartyRecord(await recordEditPorts(ctx, caller, args, "edit"));
    if (args.object === "account" && ("status" in args.patch || "ownerId" in args.patch)) {
      await ctx.runMutation(internal.onboarding.markStep, { stepId: "triage_tam", orgId: caller.orgId });
    }
    return result;
  },
});

const bulkResult = v.object({
  streamId: v.string(),
  result: v.object({
    status: v.string(), errors: v.optional(v.array(v.object({ field: v.string(), message: v.string(), rule: v.optional(v.string()), retryable: v.optional(v.boolean()) }))),
    /** An archive or restore's version, or with `conflict` the version the record is at. */
    version: v.optional(v.number()), expectedVersion: v.optional(v.number()),
  }),
});

/**
 * One change to up to 25 register rows (a list view's selection): set `values`
 * on each (a person's own edit, so receipts and history work), delete them, or
 * restore them. Each row is one Convex transaction (editRecord, objects.lifecycleFor), its register row read first
 * only when the transaction needs it; a delete appends a `lifecycle` entry, promoting an unworked row first
 * (lib/canon/partyLedger.ts writeRecordLifecycle). The action waits once for the projector at the end. Each row gets its own
 * result, keyed `streamId` (the row's id) so views.ts runBulk can drive it. A
 * retry with the same `batchKey` replays its edits instead of repeating them.
 * Only admins and managers delete and restore, as on the Deals page.
 */
export const bulkRegister = action({
  args: {
    object: v.union(v.literal("account"), v.literal("contact")),
    op: v.union(v.literal("update"), v.literal("delete"), v.literal("restore")),
    ids: v.array(v.string()),
    values: v.optional(v.record(v.string(), fieldValue)),
    batchKey: v.string(),
    /** One record's archive or restore only: the version it must be at, 0 for a row with no stream yet. */
    expectedVersion: v.optional(v.number()),
  },
  returns: v.object({ results: v.array(bulkResult), unprocessed: v.array(v.string()) }),
  handler: async (ctx, args) => {
    if (args.ids.length > BULK_MAX) throw new ConvexError(`Save at most ${BULK_MAX} records at a time`);
    if (args.op === "update" && !args.values) throw new ConvexError("An update needs values");
    if (args.expectedVersion !== undefined && (args.op === "update" || args.ids.length !== 1)) throw new ConvexError("expectedVersion applies to one record's archive or restore");
    const caller = await requireCaller(ctx);
    requireRowAccess(caller.access, args.object, args.op === "update" ? "edit" : "delete", null);
    if (args.op !== "update" && !can(caller, "deals.write")) {
      throw new ConvexError(`Only admins and managers can ${args.op === "delete" ? "archive" : "restore"} ${args.object === "account" ? "companies" : "people"}`);
    }
    const editable: readonly string[] = args.object === "account" ? EDITABLE_ACCOUNT_FIELDS : EDITABLE_CONTACT_FIELDS;
    const unknown = Object.keys(args.values ?? {}).filter((k) => !editable.includes(k) && !isLedgerEditField(args.object, k));
    if (unknown.length) throw new ConvexError(`${unknown.join(", ")} is not edited here`);
    const client = clientFor(ctx);
    const orgId = caller.orgId as Id<"organizations">;
    const ids = [...new Set(args.ids)];
    // The rows whose register row the mutation needs (objects.rowsNeeded), in one query for the whole selection: a
    // row nobody has worked, which its stream starts from, or one whose owner only the register knows.
    const { needs, access } = await ctx.runQuery(internal.objects.rowsNeeded, {
      orgId, userId: caller.userId as Id<"users">, object: args.object, ids, ...(args.op === "update" ? {} : { lifecycle: true }),
    });
    const results: Array<Infer<typeof bulkResult>> = [];
    let unsettled = false;
    for (const [i, id] of ids.entries()) {
      try {
        if (args.op === "update") {
          const out = await editRecord(ctx, caller, { object: args.object, id, patch: args.values!, idempotencyKey: `${args.batchKey}:${id}` }, "edit", { needsRow: needs[i]!, access });
          unsettled ||= !out.settled;
          results.push({ streamId: id, result: { status: "applied" } });
          continue;
        }
        const out = await writeLifecycle(ctx, client, caller, { object: args.object, id, op: args.op, needsRow: needs[i]!, ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}) });
        const { message, ...answer } = out;
        results.push({ streamId: id, result: out.status === "invalid" ? { status: "invalid", errors: [{ field: "", message: message ?? "Not saved" }] } : answer });
      } catch (cause) {
        const data: unknown = cause instanceof ConvexError ? cause.data : null;
        const errors = data && typeof data === "object" && Array.isArray((data as { errors?: unknown }).errors) ? (data as { errors: Array<{ field: string; message: string }> }).errors : null;
        results.push({ streamId: id, result: { status: "invalid", errors: errors ?? [{ field: "", message: typeof data === "string" ? data : "Could not save this record" }] } });
      }
    }
    // The projector writes each entry back to its row; wait for it once, so the list the caller reloads is current.
    // The writes are committed: a wait that fails is logged, and the results still answer.
    if (args.op !== "update" || unsettled) {
      await waitForProjector(ctx, client, caller.orgId).catch((e) => console.warn(`bulkRegister: projector wait failed: ${e instanceof Error ? e.message.slice(0, 200) : e}`));
    }
    return { results, unprocessed: [] };
  },
});

type RecordEditArgs = {
  object: "account" | "contact"; id: string; patch: RecordPatch; idempotencyKey: string;
  /** The paid provider call that found the values, when the person did not type them. */
  found?: { provider: string; callId: Id<"providerCalls"> };
  /** Values the record must still hold when the ledger writes (a module's approved proposal): else EditConflictError. */
  expect?: Record<string, string | null>;
  /** The version the record's stream must be at, 0 for none yet: else a version_conflict error (lib/canon/partyLedger.ts versionConflict). */
  expectedVersion?: number;
  /** Why the person made the edit, kept on each value it writes (an approved account hierarchy fix's quotes). */
  evidence?: string;
};

/**
 * Whether the record service's projector owns `object`'s handed-over fields, asked only when `fields` names one: a
 * worked person's edit of one then goes to the ledger alone (objects.ts writeParty). Unknown reads as not yet.
 */
export async function handedOverFor(client: Pick<RecordClient, "mode" | "contractVersion">, object: string, fields: readonly string[]): Promise<boolean | undefined> {
  if (!fields.some((field) => isHandedOver(object, field))) return undefined;
  return client.mode === "http" && atLeastVersion(await client.contractVersion(), HANDOVER_CONTRACT);
}

/** The record-service contract that keeps one register: rows on the ledger take its values from the projector. */
const REGISTER_CONTRACT = "1.8.0";

/**
 * How a person's edit is written (lib/canon/partyLedger.ts editPartyRecord):
 * the ledger's checks, the ledger, then a wait for the projector to write the
 * values back to the record-service row the TAM explorer and accounts list
 * read; the service keeps only the fields the ledger does not track.
 */
export async function recordEditPorts(
  ctx: ActionCtx, caller: { orgId: string; userId: string; access?: Access }, args: RecordEditArgs, op?: RecordOp,
): Promise<RecordEditPorts> {
  const client = clientFor(ctx);
  const orgId = caller.orgId as Id<"organizations">;
  const row = args.object === "account"
    ? await client.get(caller.orgId, args.id).then((detail) => detail?.account ?? null)
    : await client.getContact(caller.orgId, args.id);
  if (!row) throw new ConvexError(`${args.object === "account" ? "Account" : "Contact"} not found`);
  // A person's edit (CP14): their role edits the object, and they see this row.
  let references: { userId: Id<"users">; admitted: string[] } | undefined;
  if (op && caller.access) {
    requireRowAccess(caller.access, args.object, op, row);
    // Judged on the row they named: a record merged into another a moment ago still lists, and this path's ledger write
    // would land on its survivor (lib/mergedAway.ts).
    if (await ctx.runQuery(internal.objects.isMergedAway, { orgId: caller.orgId as Id<"organizations">, object: args.object, id: args.id })) throw new ConvexError(mergedAwayMessage(args.id));
    // A field hidden or read-only for the caller's role is not changed by them (CP14).
    refuseLockedWrite(caller.access, args.object, Object.keys(args.patch));
    // The members and records the edit names are theirs to name (lib/recordReferences.ts).
    references = { userId: caller.userId as Id<"users">, admitted: await admitRegisterIds(callerClient(ctx, { orgId: caller.orgId, access: caller.access }), caller.orgId, args.patch) };
  }
  // A row the register already links to a stream (a CRM-only record the projector added) is edited on that stream.
  const linked = row?.stream;
  // A record worked for the first time is promoted onto the ledger: its stream starts from the row as it was before this edit.
  const promoting = !linked && !(await ctx.runQuery(internal.canon.recordHasStream, { orgId, object: args.object, recordId: args.id }));
  const snapshot = !promoting
    ? undefined
    : args.object === "account" ? recordSnapshotOf(row as AccountRow) : contactSnapshotOf(row as ContactRow);
  const edit = {
    object: args.object, recordId: args.id, patch: args.patch, idempotencyKey: args.idempotencyKey,
    ...(snapshot ? { snapshot } : {}), ...(linked ? { streamId: linked } : {}),
  };
  const contract = client.mode === "http" ? await client.contractVersion() : null;
  return {
    object: args.object,
    register: client.mode === "http" && atLeastVersion(contract, REGISTER_CONTRACT),
    handedOver: client.mode === "http" && atLeastVersion(contract, HANDOVER_CONTRACT),
    conditional: args.expect !== undefined,
    ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}),
    check: async () => {
      const { unnamed, ...checked } = await ctx.runQuery(internal.canon.checkRecordEdit, { orgId, ...edit, ...(references ? { references } : {}), ...(args.found ? { found: true } : {}) });
      // Named by field, so the record API answers 422 for it (src/app/api/v1/_lib.ts toV1Error).
      if (unnamed?.length) throw new ConvexError({ code: "validation_failed", message: unnamed.map((e) => e.message).join("; "), errors: unnamed });
      return checked;
    },
    ledger: async (patch, at, keptAt) => {
      const out = await ctx.runMutation(internal.canon.saveRecordEdit, {
        orgId, userId: caller.userId as Id<"users">, ...edit, patch, ...(at !== undefined ? { at } : {}), ...(keptAt !== undefined ? { keptAt } : {}), ...(args.found ? { found: args.found } : {}),
        ...(args.expect ? { expect: args.expect } : {}), ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}),
        ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
      });
      return { ...out, deferred: out.status === "deferred", conflict: out.status === "conflict" };
    },
    // The edit's entry is in the ledger; the projector links the row and writes it back before this returns.
    settle: async () => {
      if (client.mode !== "http") return;
      const heads = await ctx.runQuery(internal.ledgerFeed.shardHeadsOf, { orgId });
      await client.nudgeProjector(caller.orgId, heads, process.env.CONVEX_SITE_URL, { wait: true });
    },
    service: (patch, opts) => client.edit(caller.orgId, {
      // The service keeps only its own scalar fields; custom fields (lists, checkboxes) go to the ledger only.
      object: args.object, id: args.id, patch: patch as Record<string, string | number | null>, idempotencyKey: `${args.idempotencyKey}${opts?.keySuffix ?? ""}`, actorId: caller.userId,
      ...(opts?.payload ? { payload: opts.payload } : {}),
    }),
  };
}

const defined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, x]) => x !== undefined && x !== null));

/** The fields of a record-service account a ledger stream starts from. */
export function recordSnapshotOf(row: AccountRow): RecordAccountSnapshot {
  const { id, domain, name, updatedAt, industry, employees, country, linkedinUrl, status, ownerId } = row;
  return { id, domain, name, updatedAt, ...defined({ industry, employees, country, linkedinUrl, status, ownerId }) };
}

/** The fields of a record-service contact a ledger stream starts from. */
export function contactSnapshotOf(row: ContactRow): RecordContactSnapshot {
  const { id, fullName, updatedAt, email, title, linkedinUrl, emailStatus } = row;
  return { id, fullName, updatedAt, ...defined({ email, title, linkedinUrl, emailStatus }) };
}

/** A register row as a write about it reads it (objects.writeParty `row`): the stream it links, its owner, and the row a stream starts from when it has none. */
export function registerReadOf(object: "account" | "contact", row: AccountRow | ContactRow): RegisterRead {
  return {
    ...(row.stream ? { stream: row.stream } : { snapshot: object === "account" ? recordSnapshotOf(row as AccountRow) : contactSnapshotOf(row as ContactRow) }),
    ...(row.ownerId ? { ownerId: row.ownerId } : {}),
  };
}

/** The register row a write needs (objects.rowsNeeded), read whole: never through a caller's scope, since the mutation judges the caller by it. */
export async function registerRowOf(client: RecordClient, orgId: string, object: "account" | "contact", id: string, missing?: string): Promise<RegisterRead> {
  const row = object === "account" ? await client.get(orgId, id).then((detail) => detail?.account ?? null) : await client.getContact(orgId, id);
  if (!row) throw new ConvexError(missing ?? `${object === "account" ? "Account" : "Contact"} not found`);
  return registerReadOf(object, row);
}

/** Whether a write refused itself for records.edit's path to make (objects.ts promotionRequired). */
export function isPromotionRequired(cause: unknown): cause is ConvexError<{ code: string; id?: string }> {
  return cause instanceof ConvexError && typeof cause.data === "object" && cause.data !== null && (cause.data as { code?: unknown }).code === PROMOTION_REQUIRED;
}

/** Wait until the record service's projector has written the ledger back to the register, so a list read next shows it. */
export async function waitForProjector(ctx: ActionCtx, client: Pick<RecordClient, "mode" | "nudgeProjector">, orgId: string): Promise<void> {
  if (client.mode !== "http") return;
  const heads = await ctx.runQuery(internal.ledgerFeed.shardHeadsOf, { orgId: orgId as Id<"organizations"> });
  await client.nudgeProjector(orgId, heads, process.env.CONVEX_SITE_URL, { wait: true });
}

/**
 * A person's edit of a company or person made from an action (docs/object-contract.md W5): bulk edits, an approved
 * proposal (`expect`), research's enrichment (`found`), lead conversion. It commits in one Convex transaction
 * (objects.writeFor), which seeds the stream of a row nobody has worked from the row read here first. The row is read
 * only when that transaction needs it (`needsRow`, else objects.rowsNeeded asks): a row with no stream, or one whose
 * owner only the register knows, judged for a role that sees only some records. An edit the ledger alone cannot take
 * (`promotion_required`: no record service, a field the register takes, a miss on a person nobody worked, a history
 * too large to convert here) takes records.edit's path. With `op` the caller's role, row and field locks are checked,
 * in the transaction, against the record as it stands; without it (lead conversion's own records) none is. One access
 * judges the whole edit: the member's as it stands now (objects.rowsNeeded, or `access` a caller read the same way),
 * for the references it admits and for records.edit's path; with no record service, the caller's.
 *
 * Throws as editPartyRecord does: a refusal, EditConflictError for an `expect` the record no longer holds, and
 * version_conflict for a stale `expectedVersion`. `settled`: the register row already shows the edit (records.edit's
 * path waits for the projector); with `settle` this waits too.
 */
export async function editRecord(
  ctx: ActionCtx, caller: { orgId: string; userId: string; access?: Access }, args: RecordEditArgs, op?: "edit",
  opts: { needsRow?: boolean; access?: Access | null; settle?: boolean } = {},
): Promise<{ version: number; settled: boolean }> {
  const client = clientFor(ctx);
  const orgId = caller.orgId as Id<"organizations">;
  const userId = caller.userId as Id<"users">;
  const fields = Object.keys(args.patch);
  const handedOver = await handedOverFor(client, args.object, fields);
  if (client.mode === "http" && !fields.some((field) => registerTakes(args.object, field, handedOver ?? false))) {
    const checked = op !== undefined && caller.access !== undefined;
    const target = opts.needsRow !== undefined && opts.access !== undefined
      ? { needs: [opts.needsRow], access: opts.access }
      : await ctx.runQuery(internal.objects.rowsNeeded, { orgId, userId, object: args.object, ids: [args.id], ...(checked ? {} : { unchecked: true }) });
    const access = checked ? target.access ?? caller.access! : undefined;
    // What needs no record is refused before one is read (objects.writeScoped does the same), so a member who may not
    // see a record gets one answer whether it is missing, never worked or worked.
    if (access) {
      requireRowAccess(access, args.object, "edit", null);
      refuseLockedWrite(access, args.object, fields);
    }
    const row = target.needs[0] ? await registerRowOf(client, caller.orgId, args.object, args.id) : undefined;
    // The members and records the edit names are theirs to name (lib/recordReferences.ts).
    const admitted = access ? await admitRegisterIds(callerClient(ctx, { orgId: caller.orgId, access }), caller.orgId, args.patch) : [];
    try {
      const out = await ctx.runMutation(internal.objects.writeFor, {
        orgId, userId, object: args.object, id: args.id, values: args.patch, idempotencyKey: args.idempotencyKey, admitted,
        ...(checked ? {} : { unchecked: true }), ...(row ? { row } : {}), ...(handedOver !== undefined ? { handedOver } : {}),
        ...(args.found ? { found: args.found } : {}), ...(args.expect ? { expect: args.expect } : {}),
        ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}), ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
      });
      // Named by field, as records.edit's check names them, so a bulk edit reports each (bulkRegister) and the record API answers 422.
      if (out.status === "invalid") throw new ConvexError({ code: "validation_failed", message: out.errors.map((e) => e.message).join("; ") || "Not saved", errors: out.errors });
      if (out.status === "conflict") throw args.expect === undefined && args.expectedVersion !== undefined ? versionConflict(out.version, args.expectedVersion) : new EditConflictError();
      if (opts.settle) await waitForProjector(ctx, client, caller.orgId);
      return { version: out.version, settled: opts.settle === true };
    } catch (cause) {
      if (!isPromotionRequired(cause)) throw cause;
    }
    return { version: (await editPartyRecord(await recordEditPorts(ctx, { ...caller, ...(access ? { access } : {}) }, args, op))).version, settled: true };
  }
  return { version: (await editPartyRecord(await recordEditPorts(ctx, caller, args, op))).version, settled: true };
}

/**
 * Archive or restore one register row (bulkRegister) in one Convex transaction (objects.lifecycleFor), its row read
 * first when the transaction needs it. A row the query judged worked and the transaction did not is read and tried once more.
 */
async function writeLifecycle(
  ctx: ActionCtx, client: RecordClient, caller: ActionCaller,
  a: { object: "account" | "contact"; id: string; op: "delete" | "restore"; needsRow: boolean; expectedVersion?: number },
): Promise<{ status: string; message?: string; version?: number; expectedVersion?: number }> {
  const base = {
    orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, object: a.object, id: a.id, op: a.op,
    ...(a.expectedVersion !== undefined ? { expectedVersion: a.expectedVersion } : {}),
  };
  // A missing row answers as a hidden one does (requireRowAccess's "not found"), so the answer tells nothing about rows the caller may not see.
  const read = () => registerRowOf(client, caller.orgId, a.object, a.id);
  try {
    return await ctx.runMutation(internal.objects.lifecycleFor, { ...base, ...(a.needsRow ? { row: await read() } : {}) });
  } catch (cause) {
    if (a.needsRow || !isPromotionRequired(cause)) throw cause;
    return ctx.runMutation(internal.objects.lifecycleFor, { ...base, row: await read() });
  }
}

// ───────────────────────────── Email on demand ─────────────────────────────

/** Paid email hits this workspace has used since the start of the UTC month. */
export const paidEmailHitsThisMonth = internalQuery({
  args: { orgId: v.string() },
  handler: (ctx, args): Promise<number> => paidLookupHits(ctx, args.orgId, TREG_EMAIL_ENDPOINT, Date.now()),
});

export const reserveEmailLookup = internalMutation({
  args: { orgId: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const day = new Date().toISOString().slice(0, 10);
    const row = await ctx.db
      .query("emailLookups")
      .withIndex("by_orgId_and_day", (q) => q.eq("orgId", args.orgId).eq("day", day))
      .unique();
    if (row && row.count >= EMAIL_LOOKUPS_PER_DAY) return false;
    if (row) await ctx.db.patch(row._id, { count: row.count + 1 });
    else await ctx.db.insert("emailLookups", { orgId: args.orgId, day, count: 1 });
    return true;
  },
});

export const recordProviderCall = internalMutation({
  args: {
    orgId: v.string(),
    provider: v.optional(v.union(v.literal("treg"), v.literal("deepline"), v.literal("scrapingbee"), v.literal("openrouter"))),
    endpoint: v.string(),
    feature: v.string(),
    callId: v.optional(v.string()),
    costMicro: v.number(),
    outcome: v.union(v.literal("hit"), v.literal("miss")),
  },
  handler: async (ctx, args): Promise<Id<"providerCalls">> => {
    return insertProviderCall(ctx, { ...args, provider: args.provider ?? "treg", at: Date.now() });
  },
});

/** What one lookup did. `paid` is true when a Hunter hit spent a slot of the monthly allowance; `limit_reached` means nothing was looked up. */
export type FindEmailOutcome =
  | { status: "found" | "not_found" | "already_has_email"; email: string | null; paid?: boolean; version?: number; emailStatus?: string }
  | { status: "limit_reached"; email: null; limit: "daily" | "monthly"; message: string };

/**
 * What a paid lookup reads before it spends (objects.lookupTarget): refused here when the workspace denies a lookup any
 * of `fields`, or the person was archived or merged on the ledger since the register row was read, since the write
 * would refuse it after the provider charged. The write's own refusal stays as the backstop for a race.
 */
async function lookupPreflight(ctx: ActionCtx, contact: { id: string; stream?: string }, fields: string[]) {
  const live = await ctx.runQuery(internal.objects.lookupTarget, { id: contact.id, ...(contact.stream ? { stream: contact.stream } : {}), fields });
  if (live.status === "unreadable") throw new ConvexError("This person's history is too long to check before a lookup; nothing was looked up.");
  if (live.status !== "active") throw new ConvexError(`This person was ${live.status === "deleted" ? "archived" : live.status}; nothing was looked up.`);
  return live;
}

/** After the answer the stream already holds: a lookup the workspace denies is refused before anything is spent. */
function refuseDenied(live: { denied: string[] }) {
  if (live.denied.length) throw new ConvexError(`This workspace does not let a lookup fill ${live.denied.join(" or ")}; nothing was looked up.`);
}

/**
 * A lookup's answer written to the contact, after the provider was paid for it: in one Convex transaction
 * (objects.writeAdmitted, docs/object-contract.md W4, W5), a person nobody worked starting their stream from the row
 * read before the lookup, else, for a field the register still takes or a miss on a person nobody worked, by
 * records.edit's path (`promotion_required`). Nothing is caught and dropped: a write that fails or is refused throws an
 * error that names what the lookup found, so the person who paid for it sees it. Returns the record's version after it.
 */
async function writeLookup(
  ctx: ActionCtx, caller: ActionCaller, contact: ContactRow,
  edit: { patch: Record<string, string | number | null>; idempotencyKey: string; found: { provider: string; callId: Id<"providerCalls"> } },
  found: string,
): Promise<number> {
  const failed = (message: string) => new ConvexError(`${found}, but it was not saved: ${message}`);
  try {
    const client = clientFor(ctx);
    // With no record service only records.edit's path writes the row, and below HANDOVER_CONTRACT a lookup's
    // emailStatus is the register's too (registerTakes): the mutation would only refuse, so it is not tried.
    const handedOver = client.mode === "http" ? await handedOverFor(client, "contact", Object.keys(edit.patch)) : false;
    if (client.mode === "http" && handedOver !== false) {
      try {
        const out = await ctx.runMutation(internal.objects.writeAdmitted, {
          object: "contact", id: contact.id, values: edit.patch, idempotencyKey: edit.idempotencyKey, found: edit.found, admitted: [],
          row: registerReadOf("contact", contact), ...(handedOver !== undefined ? { handedOver } : {}),
        });
        if (out.status === "invalid") throw failed(out.errors.map((e) => e.message).join("; ") || "refused");
        if (out.status === "conflict" || out.status === "proposed") throw failed(`the write answered ${out.status}`);
        return out.version;
      } catch (cause) {
        if (!isPromotionRequired(cause)) throw cause;
      }
    }
    return (await editPartyRecord(await recordEditPorts(ctx, caller, { object: "contact", id: contact.id, ...edit }, "edit"))).version;
  } catch (cause) {
    if (cause instanceof ConvexError && typeof cause.data === "string" && cause.data.startsWith(found)) throw cause;
    throw failed(cause instanceof ConvexError && typeof cause.data === "string" ? cause.data : cause instanceof Error ? cause.message : String(cause));
  }
}

/**
 * Find a contact's work email when a rep acts on it. The contact and its
 * employer domain are read from the caller's workspace (never trusted from the
 * client); the result is written back as email + emailStatus in one entry, enrichment under its providerCalls row,
 * accepted by the rep (writeLookup). A contact nobody has worked keeps a miss's status in the record service only
 * (lib/canon/partyLedger.ts editPartyRecord).
 *
 * The lookup itself runs through the provider registry (lib/providers/emailFind.ts): the workspace's own Deepline
 * account first when it connected one, which bills the workspace and so spends neither the daily reservation nor the
 * monthly allowance, then Canon's hosted treg chain on a Deepline miss, timeout or failure.
 */
export const findEmail = action({
  args: { accountId: v.string(), contactId: v.string() },
  handler: async (ctx, args): Promise<FindEmailOutcome> => {
    const caller = await requireCaller(ctx);
    const client = clientFor(ctx);
    const detail = await client.get(caller.orgId, args.accountId);
    const contact = detail?.contacts.find((c) => c.id === args.contactId);
    if (!detail || !contact) throw new ConvexError("Contact not found");
    // A paid lookup runs only on a person the caller sees and may edit (CP14), before any spend.
    requireRowAccess(caller.access, "contact", "edit", contact);
    // A role that may not write the field neither reads it here nor fills it (CP14).
    refuseLockedWrite(caller.access, "contact", ["email", "emailStatus"]);
    // The person as the ledger has them now, before any spend: a second click right after a first finds its answer.
    const live = await lookupPreflight(ctx, contact, ["email", "emailStatus"]);
    const email = live.resolved.includes("email") ? live.values.email ?? null : contact.email ?? null;
    if (email) return { status: "already_has_email", email, version: live.version };
    refuseDenied(live);
    let found: FoundEmail;
    try { found = await findWorkEmail(ctx, { orgId: caller.orgId, fullName: contact.fullName, domain: detail.account.domain }); }
    catch (error) {
      if (error instanceof EmailLookupLimit) return { status: "limit_reached", email: null, limit: error.limit, message: error.message };
      if (error instanceof ProviderUnavailable) throw new ConvexError(error.message);
      throw error instanceof TregRefusal ? new ConvexError(`Email lookup unavailable: ${error.message}`) : error;
    }
    // A provider that filed no receipt of its own answer (treg's waterfall files one per step) is cited by one here.
    const call = found.call ?? await meter(ctx, { orgId: caller.orgId, provider: "treg", capability: "email.find", endpoint: "guess_and_verify", costMicro: 0, outcome: found.email ? "hit" : "miss" });
    // A found email is enrichment from the call, accepted by the rep who ran it: it fills an empty email and loses to
    // a CRM's, and an email another contact holds is refused in the ledger and the record service alike.
    const edit = foundEmailEdit(contact.id, new Date().toISOString().slice(0, 10), found.email, { provider: found.provider, callId: call }, found.emailStatus);
    const version = await writeLookup(ctx, caller, contact, edit, found.email ? `Found ${found.email}` : `No work email found for ${contact.fullName}`);
    // The verdict the lookup stored (a miss may be `not_found`, or `not_checked` when nothing could check it), so a page shows what the record holds.
    return { status: found.email ? "found" : "not_found", email: found.email, paid: found.paid, version, emailStatus: String(edit.patch.emailStatus) };
  },
});

// ───────────────────────────── Phone on demand ─────────────────────────────

/** This workspace's phone lookups today and paid phone hits this month, from its providerCalls. */
export const phoneLookupUsage = internalQuery({
  args: { orgId: v.string() },
  handler: async (ctx, args): Promise<{ today: number; hitsThisMonth: number }> => {
    const now = Date.now();
    const [today, hitsThisMonth] = await Promise.all([
      phoneCallsToday(ctx, args.orgId, now),
      paidLookupHits(ctx, args.orgId, TREG_PHONE_ENDPOINT, now),
    ]);
    return { today, hitsThisMonth };
  },
});

export const reservePhoneLookup = internalMutation({
  args: { orgId: v.string() },
  handler: async (ctx, { orgId }): Promise<PhoneLookupReservation> => reservePhoneLookupSpend(ctx, orgId),
});

export const reservePaidEmailLookup = internalMutation({
  args: { orgId: v.string() },
  handler: async (ctx, { orgId }) => reservePaidEmailLookupSpend(ctx, orgId),
});

export const settlePaidLookup = internalMutation({
  args: { reservationId: paidLookupReservationId, hit: v.boolean() },
  handler: async (ctx, { reservationId, hit }) => settlePaidLookupSpend(ctx, reservationId, hit),
});

export type FindPhoneOutcome =
  | { status: "found" | "not_found" | "already_has_phone"; phone: string | null; version?: number }
  | { status: "limit_reached"; phone: null; limit: "daily" | "monthly"; message: string };

/**
 * Find a contact's phone when a rep asks for it, through the provider registry (lib/providers/phoneFind.ts): treg's
 * routed phone finder on the deployment's key, billed only on a hit. The contact and its employer domain are read
 * from the caller's workspace; a found number is written to the contact's stream as enrichment the rep accepted,
 * under its providerCalls row.
 */
export const findPhone = action({
  args: { accountId: v.string(), contactId: v.string() },
  handler: async (ctx, args): Promise<FindPhoneOutcome> => {
    const caller = await requireCaller(ctx);
    const client = clientFor(ctx);
    const detail = await client.get(caller.orgId, args.accountId);
    const contact = detail?.contacts.find((c) => c.id === args.contactId);
    if (!detail || !contact) throw new ConvexError("Contact not found");
    // A paid lookup runs only on a person the caller sees and may edit (CP14), before any spend.
    requireRowAccess(caller.access, "contact", "edit", contact);
    // A role that may not write the field neither reads it here nor fills it (CP14).
    refuseLockedWrite(caller.access, "contact", ["phone"]);
    const live = await lookupPreflight(ctx, contact, ["phone"]);
    const phone = live.resolved.includes("phone") ? live.values.phone ?? null : contact.phone ?? null;
    if (phone) return { status: "already_has_phone", phone, version: live.version };
    refuseDenied(live);
    const resolution = await resolveFor(ctx, caller.orgId, "phone.find");
    if (!resolution.chain.length) throw new ConvexError("Phone lookup is not configured on this deployment.");
    const reservation = await ctx.runMutation(internal.records.reservePhoneLookup, { orgId: caller.orgId });
    if ("limit" in reservation) return { status: "limit_reached", phone: null, limit: reservation.limit, message: `${reservation.limit === "daily" ? "Daily" : "Monthly"} phone lookup limit reached.` };
    const day = new Date().toISOString().slice(0, 10);
    let result;
    try {
      result = await findPhoneOn(ctx, resolution, {
        orgId: caller.orgId,
        fullName: contact.fullName,
        domain: detail.account.domain,
        ...(contact.linkedinUrl ? { linkedinUrl: contact.linkedinUrl } : {}),
        ...(contact.email ? { email: contact.email } : {}),
        idempotencyKey: `find-phone:${caller.orgId}:${contact.id}:${day}`,
      });
    } catch (err) {
      await ctx.runMutation(internal.records.settlePaidLookup, { reservationId: reservation.reservationId, hit: false });
      throw err instanceof TregRefusal ? new ConvexError(`Phone lookup unavailable: ${err.message}`) : err;
    }
    await ctx.runMutation(internal.records.settlePaidLookup, { reservationId: reservation.reservationId, hit: Boolean(result.phone) });
    const call = result.call;
    if (result.phone) {
      // Enrichment the rep accepted: it fills the empty phone and loses to a CRM's.
      const edit = { patch: { phone: result.phone }, idempotencyKey: `find-phone:${contact.id}:${day}:${result.phone}`, found: { provider: result.provider, callId: call } };
      return { status: result.status, phone: result.phone, version: await writeLookup(ctx, caller, contact, edit, `Found ${result.phone}`) };
    }
    return { status: result.status, phone: result.phone };
  },
});

// ───────────────────── A contact's emailStatus onto the ledger ─────────────────────

/**
 * One page of a workspace's live register contacts, by id, and each worked one's emailStatus as its row holds it now,
 * with when it last changed there. A deleted contact's stream takes no writes until it is restored; a run after the
 * restore reaches it.
 */
/** A record service read, tried again after a short wait: one dropped request must not end a workspace's run. */
async function readAgain<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await read(); }
    catch (error) {
      if (attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 500));
    }
  }
}

export async function workedEmailStatuses(client: RecordClient, orgId: string, cursor?: string): Promise<{ rows: RegisterEmailStatus[]; nextCursor: string | null; statusNotNew: number }> {
  const listed = await readAgain(() => client.listRegister(orgId, "contact", { sort: { field: "id", dir: "asc" }, limit: 200, ...(cursor ? { cursor } : {}) }));
  const worked = listed.rows.filter((r) => r.stream);
  const rows: RegisterEmailStatus[] = [];
  // A person's triage status, which only the register keeps (docs/object-contract.md W4): the read of a worked row carries it.
  let statusNotNew = 0;
  for (let i = 0; i < worked.length; i += 10) {
    // Settled, so a failed read leaves no request of its batch running when the action ends.
    const settled = await Promise.allSettled(worked.slice(i, i + 10).map((r) => readAgain(() => client.getContact(orgId, r.id))));
    const failed = settled.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
    const got = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    for (const c of got) {
      if (c?.stream) rows.push({ recordId: c.id, streamId: c.stream, emailStatus: c.emailStatus ?? null, at: c.fieldUpdatedAt?.emailStatus ?? c.updatedAt });
      if (c && (c.status ?? "new") !== "new") statusNotNew++;
    }
  }
  return { rows, nextCursor: listed.nextCursor, statusNotNew };
}

/** Rows a run samples by id: ones it did not find equal, copy or leave to a newer write. */
const EMAIL_STATUS_SAMPLES = 50;

const emailStatusTotals = v.object({
  counts: v.record(v.string(), v.number()),
  samples: v.array(v.object({ orgId: v.string(), recordId: v.string(), outcome: v.string(), detail: v.optional(v.string()) })),
  failedOrgs: v.array(v.string()),
});
type EmailStatusTotals = typeof emailStatusTotals.type;

/** Outcomes that need no sample: the row is in step, or the run brought it in step or left a newer value. */
const SETTLED = new Set(["copied", "same", "held", "equal"]);

const emailStatusRunArgs = {
  orgId: v.optional(v.id("organizations")),
  /** A run over every workspace: the one it is in, and the organizations cursor past it. */
  current: v.optional(v.id("organizations")), orgCursor: v.optional(v.union(v.string(), v.null())),
  cursor: v.optional(v.string()), totals: v.optional(emailStatusTotals),
  /** How many times this page has failed so far. */
  attempt: v.optional(v.number()),
};
type EmailStatusRunArgs = { orgId?: Id<"organizations">; current?: Id<"organizations">; orgCursor?: string | null; cursor?: string; totals?: EmailStatusTotals; attempt?: number };
/** A page that fails is run again this many times in all, 15 s then 45 s later: long enough for a record service restart. */
const EMAIL_STATUS_PAGE_ATTEMPTS = 3;

/**
 * One register page of one workspace per invocation, through every workspace or only `orgId`, carrying its totals to
 * the next invocation it schedules. The last one logs `<name> done {...}` and returns the totals with `done: true`.
 */
async function runEmailStatuses(
  ctx: ActionCtx, a: EmailStatusRunArgs, name: "backfillContactEmailStatus" | "checkContactEmailStatus",
  visit: (orgId: Id<"organizations">, rows: RegisterEmailStatus[]) => Promise<RowOutcome[]>,
): Promise<EmailStatusTotals & { done: boolean }> {
  const totals: EmailStatusTotals = a.totals ?? { counts: {}, samples: [], failedOrgs: [] };
  const next = name === "backfillContactEmailStatus" ? internal.records.backfillContactEmailStatus : internal.records.checkContactEmailStatus;
  const finish = () => {
    console.log(`${name} done ${JSON.stringify(totals)}`);
    return { ...totals, done: true };
  };
  let org = a.orgId ?? a.current;
  let orgCursor = a.orgCursor ?? null;
  if (!org) {
    const page = await ctx.runQuery(internal.canon.nextOrganization, { cursor: orgCursor });
    if (!page.orgId) {
      if (page.done) return finish();
      await ctx.scheduler.runAfter(0, next, { orgCursor: page.cursor, totals });
      return { ...totals, done: false };
    }
    org = page.orgId;
    orgCursor = page.cursor;
  }
  const here = a.orgId ? { orgId: a.orgId } : { current: org, orgCursor };
  let cursor: string | null = null;
  try {
    const page = await workedEmailStatuses(clientFor(ctx), org, a.cursor);
    const outcomes = await visit(org, page.rows);
    // Counted only once the page is through, so a page run again is counted once.
    cursor = page.nextCursor;
    totals.counts.contacts = (totals.counts.contacts ?? 0) + page.rows.length;
    totals.counts.workedStatusNotNew = (totals.counts.workedStatusNotNew ?? 0) + page.statusNotNew;
    for (const row of outcomes) {
      totals.counts[row.outcome] = (totals.counts[row.outcome] ?? 0) + 1;
      if (!SETTLED.has(row.outcome) && totals.samples.length < EMAIL_STATUS_SAMPLES) totals.samples.push({ orgId: org, ...row });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 300) : String(error);
    const attempt = (a.attempt ?? 0) + 1;
    if (attempt < EMAIL_STATUS_PAGE_ATTEMPTS) {
      console.warn(`${name}: ${org} page failed, running it again (${attempt}/${EMAIL_STATUS_PAGE_ATTEMPTS}): ${message}`);
      await ctx.scheduler.runAfter(attempt === 1 ? 15_000 : 45_000, next, { ...here, ...(a.cursor ? { cursor: a.cursor } : {}), totals, attempt });
      return { ...totals, done: false };
    }
    // A workspace the record service still cannot read is reported and skipped. Rerun it by orgId, from this cursor.
    console.error(`${name}: ${org} failed at cursor ${a.cursor ?? "(start)"}: ${message}`);
    totals.failedOrgs.push(org);
  }
  if (cursor) await ctx.scheduler.runAfter(0, next, { ...here, cursor, totals });
  else if (a.orgId) return finish();
  else await ctx.scheduler.runAfter(0, next, { orgCursor, totals });
  return { ...totals, done: false };
}

/**
 * docs/object-contract.md W4 step 2: give every worked contact's stream its register row's emailStatus
 * (lib/canon/partyLedger.ts copyRegisterEmailStatus). Resumable and idempotent: a second run copies nothing. Run it
 * with no arguments and read the `backfillContactEmailStatus done` log line.
 */
export const backfillContactEmailStatus = internalAction({
  args: emailStatusRunArgs,
  handler: async (ctx, a): Promise<EmailStatusTotals & { done: boolean }> => runEmailStatuses(ctx, a, "backfillContactEmailStatus", async (orgId, rows) => {
    const out: RowOutcome[] = [];
    await resubmitSplitting(rows, (left) => ctx.runMutation(internal.canon.copyRegisterEmailStatuses, { orgId, rows: left }), out);
    return out;
  }),
});

/**
 * The narrow step's gate (docs/object-contract.md W4): every live worked contact's folded emailStatus against its
 * register row's, run as the backfill is. Zero `missing`, `differs` and `extra` unblocks it; a skipped row is counted
 * under its reason (`merged`, `noStream`, `tooLong`, `failed`) and sampled by id. `workedStatusNotNew` counts worked
 * contacts whose triage `status` is not `new`, the first half of what decides whether `status` stays editable: the
 * register list page carries no `status`, so contacts nobody has worked are not counted here.
 */
export const checkContactEmailStatus = internalAction({
  args: emailStatusRunArgs,
  handler: async (ctx, a): Promise<EmailStatusTotals & { done: boolean }> => runEmailStatuses(ctx, a, "checkContactEmailStatus", async (orgId, rows) => {
    const out: RowOutcome[] = [];
    await resubmitSplitting(rows, async (left) => {
      const page = await ctx.runQuery(internal.canon.compareRegisterEmailStatuses, { orgId, rows: left });
      const outcomes = page.outcomes.map((o) => ({
        recordId: o.recordId, outcome: o.verdict,
        ...(o.verdict === "equal" ? {} : { detail: `register ${o.register ?? "none"}, ledger ${o.ledger ?? "none"}${o.source ? ` (${o.source})` : ""}` }),
      }));
      return { outcomes, unprocessed: page.unprocessed };
    }, out);
    return out;
  }),
});

/** Contacts countContactStatus samples by id, across every workspace it reads. */
const CONTACT_STATUS_SAMPLES = 20;

const contactStatusTotals = v.object({
  contacts: v.number(),
  statusNotNew: v.number(),
  /** Contacts per triage status, `new` included. */
  byStatus: v.record(v.string(), v.number()),
  samples: v.array(v.object({ orgId: v.string(), id: v.string(), status: v.string() })),
  failedOrgs: v.array(v.string()),
});
type ContactStatusTotals = typeof contactStatusTotals.type;

/**
 * How many register contacts have a triage `status` other than `new`, worked or not, with up to 20 sample ids
 * (docs/object-contract.md W4: `status` leaves EDITABLE_CONTACT_FIELDS only if none does). It reads only. One page of
 * one workspace's contacts per invocation (`contacts/list`, whose rows carry `status`), through every workspace or only
 * `orgId`, scheduling the next as checkContactEmailStatus does. The last logs `countContactStatus done {...}` and
 * returns the totals with `done: true`. A workspace whose page fails after three tries is listed in `failedOrgs`.
 */
export const countContactStatus = internalAction({
  args: {
    orgId: v.optional(v.id("organizations")),
    current: v.optional(v.id("organizations")), orgCursor: v.optional(v.union(v.string(), v.null())),
    cursor: v.optional(v.string()), totals: v.optional(contactStatusTotals),
  },
  handler: async (ctx, a): Promise<ContactStatusTotals & { done: boolean }> => {
    const totals: ContactStatusTotals = a.totals ?? { contacts: 0, statusNotNew: 0, byStatus: {}, samples: [], failedOrgs: [] };
    const finish = () => {
      console.log(`countContactStatus done ${JSON.stringify(totals)}`);
      return { ...totals, done: true };
    };
    let org = a.orgId ?? a.current;
    let orgCursor = a.orgCursor ?? null;
    if (!org) {
      const page = await ctx.runQuery(internal.canon.nextOrganization, { cursor: orgCursor });
      if (!page.orgId) {
        if (page.done) return finish();
        await ctx.scheduler.runAfter(0, internal.records.countContactStatus, { orgCursor: page.cursor, totals });
        return { ...totals, done: false };
      }
      org = page.orgId;
      orgCursor = page.cursor;
    }
    const here = a.orgId ? { orgId: a.orgId } : { current: org, orgCursor };
    let cursor: string | null = null;
    try {
      const page = await readAgain(() => clientFor(ctx).listContacts(org, { limit: 200, ...(a.cursor ? { cursor: a.cursor } : {}) }));
      cursor = page.nextCursor;
      for (const c of page.rows) {
        const status = c.status || "new";
        totals.contacts++;
        totals.byStatus[status] = (totals.byStatus[status] ?? 0) + 1;
        if (status === "new") continue;
        totals.statusNotNew++;
        if (totals.samples.length < CONTACT_STATUS_SAMPLES) totals.samples.push({ orgId: org, id: c.id, status });
      }
    } catch (error) {
      console.error(`countContactStatus: ${org} failed at cursor ${a.cursor ?? "(start)"}: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`);
      totals.failedOrgs.push(org);
    }
    if (cursor) await ctx.scheduler.runAfter(0, internal.records.countContactStatus, { ...here, cursor, totals });
    else if (a.orgId) return finish();
    else await ctx.scheduler.runAfter(0, internal.records.countContactStatus, { orgCursor, totals });
    return { ...totals, done: false };
  },
});
