/**
 * Native CRM records (accounts/contacts), proxied to the WS1 record service
 * via convex/lib/recordClient.ts and always scoped to the caller's orgId.
 *
 * While RECORD_SERVICE_URL is unset the client runs its fake over the
 * `fakeRecord*` tables below, so dev edits persist across reloads. A worked row
 * reads with its stream laid over it (objects.ts fakeRowsWithStreams), as the
 * record service's projector writes it back.
 */
import { rehearsalCtx, rehearseArg, rehearsed } from "./lib/rehearsal";
import { can, refusal } from "./lib/capabilities";
import { ConvexError, v, type Infer, type ObjectType } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { action, internalAction, internalMutation, internalQuery, type ActionCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser } from "./lib";
import { accessFor, type readerOf } from "./permissions";
import { canSeeRecord, mayUpsertPeople, permissionOf, refuseLockedWrite, requireRowAccess, mayWriteField, type Access } from "./lib/access";
import type { KnownCompany } from "./staging";

export { requireRowAccess };
import { scopedRecordClient } from "./lib/scopedRecordClient";
import { peopleFilterClient } from "./lib/peopleFilterClient";
import { EditConflictError, foundEmailEdit, resubmitSplitting, versionConflict, type RecordAccountSnapshot, type RegisterEmailStatus, type RegisterRead, type RowOutcome, type RecordContactSnapshot, type RecordPatch } from "./lib/canon/partyLedger";
import { partyFieldValue as fieldValue } from "./lib/objects/validators";
import { HANDOVER_CONTRACT, isHandedOver } from "./lib/objects/registerKept";
// objects.ts imports this module too; these run only inside handlers, after both have loaded.
import { fakeRowsWithStreams, handoverRefusal, KEPT_BY_REGISTER, partyFieldErrors } from "./objects";
import { PHONE_LOOKUP_MAX_COST_USD, TREG_PHONE_ENDPOINT } from "./lib/phoneFinder";
import { paidLookupReservationId, reservePhoneLookupSpend, reservePaidEmailLookupSpend, reserveEmailChecks, settlePaidLookupSpend, type PaidLookupLimit, type PaidLookupReservation } from "./lib/spendLimits";
import type { Target } from "./nightlyEmails";
import { TregRefusal } from "./lib/treg";
import { creditsLift, EmailLookupLimit, findWorkEmail, limitPeriod, lookupLimitMessage, type BackgroundEmail, type FoundEmail } from "./lib/providers/emailFind";
import { findPhone as findPhoneOn } from "./lib/providers/phoneFind";
import { meter, resolveFor } from "./lib/providers/meter";
import { EMAIL_LOOKUPS_PER_DAY, ProviderUnavailable } from "./lib/providers/registry";
import type { AutomationMark } from "./lib/automations";
import { CREDIT_USD } from "./lib/creditPacks";
import { filterValidator } from "./lib/scopeValidators";
import { foldFitChart, type AccountsChart } from "./lib/chartBins";
import { parseQuery } from "../modules/kernel/icpQuery";
import { accountCriteria } from "./lib/icpCriteria";
import { insertProviderCall, paidLookupHits, phoneCallsToday } from "./lib/providerCallUsage";
import { EMAIL_LOOKUP_MAX_COST_USD, TREG_EMAIL_ENDPOINT } from "./lib/emailFinder";
import {
  createConflict,
  UpsertRejected,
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
import { EDITABLE_ACCOUNT_FIELDS, EDITABLE_CONTACT_FIELDS, editRequestKey, reusedEditKeyMessage } from "./lib/recordEditFields";
import { BULK_MAX } from "./lib/objects/views";
import { upsertAccount, upsertContact } from "./lib/objects/createArgs";
import { admitRegisterIds } from "./lib/recordReferences";
import { icpGateValidator } from "./lib/scoreHistory";
import { ACTIVITY_OBJECT } from "../modules/kernel/reportLanguage";
import type { ActivityReportContext } from "./moduleActivities";
import { handingOver } from "./lib/accountHandovers";

// ───────────────────────────── Fake store (Convex tables) ─────────────────────────────
//
// The fake keeps register rows in Convex tables. Its queries read them raw; convexFakeStore then lays each worked
// record's stream over its row through fakeOverlay (objects.ts fakeRowsWithStreams), in as many transactions as the
// rows need, so a read in this mode shows what the record service's projector would have written.

/** Rows per page of the action-side store's walk of a workspace (10k+ for TAM seeds). */
const FAKE_PAGE = 1000;
/** Stop paging here: past it the fake is the wrong tool and the record service should be used. */
const FAKE_ACCOUNT_MAX = 50_000;
const FAKE_CONTACT_MAX = 50_000;
/** A fake rescore commits all its scores in one transaction; larger workspaces need the record service. */
const FAKE_RESCORE_MAX = 2000;

/**
 * Commit a fake rescore's scores (convexFakeStore.rescore computed them over the overlaid rows) with its ICP version:
 * refused for a stale version, nothing for the version already applied.
 */
export const fakeRescore = internalMutation({
  args: {
    ws: v.string(), version: v.optional(v.number()), gates: v.array(icpGateValidator),
    scores: v.array(v.object({ id: v.string(), fit: v.number(), icpIds: v.optional(v.array(v.string())) })),
  },
  handler: async (ctx, { ws, version, gates, scores }): Promise<{ rescored: number; gates: IcpGate[] }> => {
    const meta = await ctx.db.query("fakeRecordKeys").withIndex("by_ws_key", (q) => q.eq("ws", ws).eq("key", "__fitVersion")).unique();
    const accepted = meta?.response.version as number | undefined;
    if (accepted !== undefined) {
      if (version === undefined || version < accepted) throw new ConvexError("stale ICP version");
      if (version === accepted) return { rescored: 0, gates: meta?.response.gates ?? [] };
    }
    for (const s of scores) {
      const doc = await ctx.db.query("fakeRecordAccounts").withIndex("by_ws_recordId", (q) => q.eq("ws", ws).eq("recordId", s.id)).first();
      if (doc) await ctx.db.patch(doc._id, { row: { ...(doc.row as AccountRow), fit: s.fit, ...(s.icpIds ? { icpIds: s.icpIds } : {}) } });
    }
    const response = { ...(version === undefined ? {} : { version }), gates };
    if (meta) await ctx.db.patch(meta._id, { response });
    else await ctx.db.insert("fakeRecordKeys", { ws, key: "__fitVersion", response });
    return { rescored: scores.length, gates };
  },
});

/**
 * Lay worked records' streams over fake rows, as many as fit one transaction's budget (objects.ts fakeRowsWithStreams):
 * `done` rows, in order; the caller sends the rest again. `contiguous`: one page of the id-ordered index.
 */
export const fakeOverlay = internalQuery({
  args: { ws: v.string(), object: v.union(v.literal("account"), v.literal("contact")), rows: v.array(v.any()), contiguous: v.boolean() },
  handler: (ctx, a): Promise<{ rows: Array<AccountRow | ContactRow>; done: number }> =>
    fakeRowsWithStreams(ctx, a.ws, a.object, a.rows as Array<AccountRow | ContactRow>, a.contiguous),
});

/** `rows` with their streams laid over them, in as many fakeOverlay transactions as they need. */
async function overlaid<R extends AccountRow | ContactRow>(ctx: ActionCtx, ws: string, object: "account" | "contact", rows: readonly R[], contiguous: boolean): Promise<R[]> {
  const out: R[] = [];
  for (let rest = rows; rest.length;) {
    const part: { rows: Array<AccountRow | ContactRow>; done: number } = await ctx.runQuery(internal.records.fakeOverlay, { ws, object, rows: [...rest], contiguous });
    out.push(...(part.rows as R[]));
    rest = rest.slice(part.done);
  }
  return out;
}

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

export const fakeContactsPage = internalQuery({
  args: { ws: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("fakeRecordContacts")
      .withIndex("by_ws_recordId", (q) => q.eq("ws", args.ws))
      .paginate(args.paginationOpts);
    return { ...page, page: page.page.map((d) => d.row as ContactRow) };
  },
});

/** Every row of a workspace's `object`, a page at a time, each page overlaid (as one contiguous page of the index). */
async function fakeAll<R extends AccountRow | ContactRow>(ctx: ActionCtx, ws: string, object: "account" | "contact"): Promise<R[]> {
  const rows: R[] = [];
  const max = object === "account" ? FAKE_ACCOUNT_MAX : FAKE_CONTACT_MAX;
  let cursor: string | null = null;
  for (;;) {
    const result: { page: R[]; isDone: boolean; continueCursor: string } = await ctx.runQuery(
      object === "account" ? internal.records.fakeAccountsPage : internal.records.fakeContactsPage,
      { ws, paginationOpts: { numItems: FAKE_PAGE, cursor } },
    ) as { page: R[]; isDone: boolean; continueCursor: string };
    rows.push(...(await overlaid(ctx, ws, object, result.page, true)));
    if (result.isDone || rows.length >= max) return rows;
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

/** A company's people as the fake stores them (at most 500). */
export const fakeContacts = internalQuery({
  args: { ws: v.string(), accountId: v.string() },
  handler: async (ctx, args): Promise<ContactRow[]> => {
    const docs = await ctx.db
      .query("fakeRecordContacts")
      .withIndex("by_ws_accountId", (q) => q.eq("ws", args.ws).eq("accountId", args.accountId))
      .take(500);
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

export const fakeCreateAccounts = internalMutation({
  args: { ws: v.string(), key: v.string(), rows: v.array(v.any()) },
  handler: async (ctx, { ws, key, rows }): Promise<UpsertResponse | null> => {
    const seen = await ctx.db.query("fakeRecordKeys").withIndex("by_ws_key", q => q.eq("ws", ws).eq("key", key)).first();
    if (seen) return seen.response;
    const existing = await ctx.db.query("fakeRecordAccounts").withIndex("by_ws_recordId", q => q.eq("ws", ws)).take(FAKE_OBJECT_MAX + 1);
    if (existing.length > FAKE_OBJECT_MAX) throw new Error("Use the record service for large workspaces");
    if (createConflict(rows, existing.map(d => d.row))) return null;
    for (const row of rows) await ctx.db.insert("fakeRecordAccounts", { ws, recordId: row.id, row });
    const response = { upserted: rows.length, ids: rows.map(r => r.id) };
    await ctx.db.insert("fakeRecordKeys", { ws, key, response });
    return response;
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
    // Scored as the register reads them (worked rows overlaid, archived, merged and erased ones left out, as the record
    // service's rescore does), on this side; the mutation commits the scores with the ICP version.
    async rescore(ws, icp, version, gates) {
      const live = <T extends { deletedAt?: unknown }>(rows: T[]) => rows.filter((r) => !r.deletedAt);
      const accounts = live(await fakeAll<AccountRow & { deletedAt?: number }>(ctx, ws, "account"));
      const contacts = live(await fakeAll<ContactRow & { deletedAt?: number }>(ctx, ws, "contact"));
      if (accounts.length > FAKE_RESCORE_MAX || contacts.length > FAKE_RESCORE_MAX) {
        throw new ConvexError(`Use the record service to rescore this workspace: the built-in register rescored up to ${FAKE_RESCORE_MAX} companies and ${FAKE_RESCORE_MAX} people`);
      }
      const weights = { base: icp.base ?? 0, industries: icp.industries ?? {}, countries: icp.countries ?? {}, employeeBands: icp.employeeBands ?? [] };
      const scored = scoreFakeAccounts(accounts, contacts, weights, gates ?? []);
      return ctx.runMutation(internal.records.fakeRescore, {
        ws, ...(version === undefined ? {} : { version }), gates: gates ?? [],
        scores: scored.map((r) => ({ id: r.id, fit: r.fit, ...(r.icpIds ? { icpIds: r.icpIds } : {}) })),
      });
    },
    provision: (ws) => ctx.runMutation(internal.records.fakeProvision, { ws }),
    allAccounts: (ws) => fakeAll<AccountRow>(ctx, ws, "account"),
    async getAccount(ws, id) {
      const rows = await ctx.runQuery(internal.records.fakeGetAccounts, { ws, ids: [id] });
      return (await overlaid(ctx, ws, "account", rows, false))[0] ?? null;
    },
    async getAccountsByIds(ws, ids) {
      const out = new Map<string, AccountRow>();
      for (let i = 0; i < ids.length; i += PUT_CHUNK) {
        const rows = await ctx.runQuery(internal.records.fakeGetAccounts, { ws, ids: ids.slice(i, i + PUT_CHUNK) });
        for (const row of await overlaid(ctx, ws, "account", rows, false)) out.set(row.id, row);
      }
      return out;
    },
    allContacts: (ws) => fakeAll<ContactRow>(ctx, ws, "contact"),
    async getContact(ws, id) {
      const row = await ctx.runQuery(internal.records.fakeGetContact, { ws, id });
      return row ? (await overlaid(ctx, ws, "contact", [row], false))[0]! : null;
    },
    contactsFor: async (ws, accountId) => overlaid(ctx, ws, "contact", await ctx.runQuery(internal.records.fakeContacts, { ws, accountId }), false),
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
    createAccounts: (ws, key, rows) => ctx.runMutation(internal.records.fakeCreateAccounts, { ws, key, rows }),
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

/** `by`: who a background job adds companies for (a signed-in caller is known without it), whose role the lookup of their blanks keeps to. */
export function clientFor(ctx: ActionCtx, by?: Id<"users">): RecordClient {
  const client = recordClient({ store: convexFakeStore(ctx), objects: convexFakeObjectSource(ctx) });
  return {
    ...client,
    async upsertAccounts(ws, body) {
      const out = await client.upsertAccounts(ws, body);
      // New companies' blanks are looked up in the background (convex/companyFill.ts). They are saved whatever comes of that.
      if (out.created) await ctx.runMutation(internal.companyFill.request, { orgId: ws as Id<"organizations">, ...(by ? { userId: by } : {}) })
        .catch((error) => console.warn(`company fill not asked for: ${error instanceof Error ? error.message : String(error)}`));
      return out;
    },
  };
}

// ───────────────────────────── Caller scope ─────────────────────────────

/**
 * The caller of an action, with their access (CP14, convex/permissions.ts
 * accessFor): every record read an action serves is narrowed by it.
 */
export type ActionCaller = { orgId: string; userId: string; name: Doc<"users">["name"]; role: Doc<"users">["role"]; capabilities?: readonly string[]; access: Access;
  /** Set when a scheduled job reads as this member with nobody signed in: internal queries that ask who is there are told by it. */
  as?: { orgId: Id<"organizations">; userId: Id<"users"> } };

/** The signed-in caller as an action sees them (callerContext), read in the caller's query. */
export async function callerOf(ctx: QueryCtx): Promise<ActionCaller | null> {
  const user = await getCurrentUser(ctx);
  if (!user) return null;
  return { orgId: user.orgId as string, userId: user._id as string, name: user.name, role: user.role, ...(user.capabilities ? { capabilities: user.capabilities } : {}), access: await accessFor(ctx, user) };
}

/** A member as a scheduled job reads for them, with the access they have now (permissions.readerOf). For reads: nobody is there to write. */
export function memberCaller({ user, access }: NonNullable<Awaited<ReturnType<typeof readerOf>>>, as: NonNullable<ActionCaller["as"]>): ActionCaller {
  return { orgId: as.orgId, userId: as.userId, name: user.name, role: user.role, ...(user.capabilities ? { capabilities: user.capabilities } : {}), access, as };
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
  if (caller.access.readOnly && !opts.read) throw new ConvexError("This agent has read-only access.");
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
    listBatch: (ws, queries) => base.listBatch(ws, queries),
    aggregateBatch(ws, object, reqs) {
      return object === ACTIVITY_OBJECT
        ? Promise.all(reqs.map((req) => activityClient.aggregate(ws, object, req)))
        : base.aggregateBatch(ws, object, reqs);
    },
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
    }, {
      parties: (ids) => ctx.runQuery(internal.activityTargets.partiesOfMeetings, { orgId: orgId as Id<"organizations">, accesses: [...accesses], ids }),
      survivors: (object, ids) => ctx.runQuery(internal.dealCommittee.survivors, { orgId: orgId as Id<"organizations">, object, ids }),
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
    /** Only the companies this import's review added (staging.ts landedIds). */
    importJob: v.optional(v.id("backgroundJobs")),
  },
  handler: async (ctx, args): Promise<AccountsListResponse> => {
    const caller = await requireCaller(ctx, { read: true });
    const { lines, importJob, ...rest } = args;
    if ((lines?.length ?? 0) > 8) throw new ConvexError("Filter by at most 8 query lines.");
    const criteria = (lines ?? []).map(lineCriteria);
    const ids = importJob && await ctx.runQuery(internal.staging.landedIds, { jobId: importJob, kind: "account" });
    const filter = { ...rest.filter, ...(criteria.length ? { criteria } : {}), ...(ids ? { ids } : {}) };
    return callerClient(ctx, caller).list(caller.orgId, { ...rest, ...(rest.filter || Object.keys(filter).length ? { filter } : {}), limit: Math.min(args.limit ?? 50, 200) });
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

const contactColumn = v.union(v.literal("fullName"), v.literal("title"), v.literal("email"));
export const listContacts = action({
  args: {
    column: v.optional(v.object({ field: contactColumn, contains: v.string(), missing: v.boolean() })),
    sort: v.optional(v.object({ field: contactColumn, descending: v.boolean() })),
    /** Only the people this import's review added (staging.ts landedIds), those at the best-fitting companies first unless sorted. */
    importJob: v.optional(v.id("backgroundJobs")),
    accountId: v.optional(v.string()),
    /** The people at any of these companies, at most 200. */
    accountIds: v.optional(v.array(v.string())),
    q: v.optional(v.string()),
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
    /** Also count everyone the filters match by seniority, for the People chart. Absent when the caller's role hides titles. */
    levels: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<ContactsListResponse & { accountNames: Record<string, string> }> => {
    const caller = await requireCaller(ctx, { read: true });
    const client = callerClient(ctx, caller);
    const ids = args.importJob && await ctx.runQuery(internal.staging.landedIds, { jobId: args.importJob, kind: "contact" });
    const page = await client.listContacts(caller.orgId, {
      filter: { ...(ids ? { ids } : {}), accountId: args.accountId, ...(args.accountIds ? { accountIds: args.accountIds } : {}), q: args.q },
      column: args.column, sort: args.sort ?? (ids ? { field: "accountFit", descending: true } : undefined),
      cursor: args.cursor,
      limit: Math.min(args.limit ?? 50, 200),
      ...(args.levels ? { levels: true } : {}),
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

const upsertArgs = {
  object: v.union(v.literal("account"), v.literal("contact")),
  accounts: v.optional(v.array(upsertAccount)),
  contacts: v.optional(v.array(upsertContact)),
  /** The contacts' company, added with them when the register has none at its domain. A write the role refuses leaves neither. */
  company: v.optional(v.object({ domain: v.string(), name: v.string() })),
  idempotencyKey: v.string(),
};

/**
 * Add accounts (keyed by domain) or contacts (deduplicated by the record
 * service) to the register as unworked rows, like a population job does.
 * Fill-only: a row that already exists keeps its values and only gains the
 * ones it lacks; change values with `edit`, which goes through the ledger.
 */
export const upsert = action({
  args: upsertArgs,
  handler: async (ctx, args): Promise<UpsertResponse> => upsertAs(ctx, await requireCaller(ctx), args),
});

/** Companies with the blanks a search of the workspace can fill (staging.ts knownCompanies), as adding them from its review would. */
async function withKnownFacts<T extends { domain: string }>(ctx: ActionCtx, access: Access, companies: T[]): Promise<T[]> {
  const known: Record<string, KnownCompany> = await ctx.runQuery(internal.staging.knownCompanies, { domains: [...new Set(companies.map((c) => normalizeDomain(c.domain)))] });
  return companies.map((company) => {
    const facts = Object.entries(known[normalizeDomain(company.domain)] ?? {}).filter(([field]) => mayWriteField(access, "account", field));
    return { ...Object.fromEntries(facts), ...company };
  });
}

/** `upsert` for a caller an action has admitted already (addPerson.ts). */
export async function upsertAs(ctx: ActionCtx, caller: ActionCaller, args: ObjectType<typeof upsertArgs>): Promise<UpsertResponse> {
  requireRowAccess(caller.access, args.object, "create", null);
  const records = args.object === "account" ? args.accounts : args.contacts;
  if (!records?.length) throw new ConvexError(`Pass at least one ${args.object} in ${args.object}s`);
  if (records.length > UPSERT_MAX) throw new ConvexError(`Add at most ${UPSERT_MAX} records at a time`);
  const client = clientFor(ctx, caller.userId as Id<"users">);
  // A field the caller's role may not change is not supplied by them either (CP14).
  for (const r of records) refuseLockedWrite(caller.access, args.object, Object.keys(r).map((k) => k === "accountDomain" ? "accountId" : k));
  const p = permissionOf(caller.access, "account");
  const createOnly = !p.edit || p.visibility !== "all" ? { createOnly: true } : {};
  if (args.object === "contact" && !mayUpsertPeople(caller.access)) throw new ConvexError("Your role can't add people directly. Ask an admin or manager to add them.");
  const contacts = args.contacts?.map((contact) => ({ ...contact }));
  let newCompany: typeof args.company;
  if (args.object === "contact") {
    const scoped = callerClient(ctx, caller);
    for (const contact of contacts!) {
      // Resolve domains through the same scoped register used to admit lookup writes.
      const accountId = contact.accountId ?? (contact.accountDomain
        ? (await scoped.listRegister(caller.orgId, "account", { filter: [{ field: "domain", op: "eq", value: normalizeDomain(contact.accountDomain) }], limit: 1 })).rows[0]?.id
        : undefined);
      if (!accountId && args.company && contact.accountDomain && normalizeDomain(contact.accountDomain) === normalizeDomain(args.company.domain)) {
        newCompany = args.company;
        continue;
      }
      const admitted = accountId ? await admitRegisterIds(scoped, caller.orgId, { accountId }) : [];
      if (!accountId || !admitted.includes(accountId)) throw new ConvexError("Company must name a record you can see");
      contact.accountId = accountId;
    }
  }
  if (newCompany) {
    requireRowAccess(caller.access, "account", "create", null);
    refuseLockedWrite(caller.access, "account", Object.keys(newCompany));
    // Nobody owns a new company, and a role that wouldn't see it can't put a person there.
    if (!canSeeRecord(caller.access, "account", true, null)) throw new ConvexError("Company must name a record you can see");
  }
  const accounts = args.accounts && await withKnownFacts(ctx, caller.access, args.accounts);
  if (newCompany) [newCompany] = await withKnownFacts(ctx, caller.access, [newCompany]);
  const key = args.idempotencyKey;
  const attempt = crypto.randomUUID();
  const pending = await ctx.runMutation(internal.apiIdempotency.claim, { key, attempt, member: { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users"> }, request: { op: "records.upsert", object: args.object, records, ...(args.company ? { company: args.company } : {}) } });
  const body = { source: "api", idempotencyKey: `api:${caller.userId}:${key}`, fill: "missing" as const };
  let result: UpsertResponse;
  let companyAdded = false;
  try {
    if (newCompany) {
      const added = await client.upsertAccounts(caller.orgId, { ...body, idempotencyKey: `${body.idempotencyKey}:company`, records: [newCompany], ...createOnly });
      const refused = added.rejected?.[0];
      if (refused) throw new UpsertRejected(refused.reason);
      companyAdded = added.created !== 0 && !added.redirected;
      if (!added.ids[0] || (!companyAdded && !await callerClient(ctx, caller).get(caller.orgId, added.ids[0])))
        throw new UpsertRejected("Company must name a record you can see");
      for (const contact of contacts!) contact.accountId ??= added.ids[0];
    }
    result = args.object === "contact"
      ? await client.upsertContacts(caller.orgId, { ...body, records: contacts! })
      : await client.upsertAccounts(caller.orgId, { ...body, records: accounts!, ...createOnly });
  } catch (error) {
    // An ambiguous transport failure may already have committed. Keep its binding until expiry.
    if (error instanceof UpsertRejected) {
      if (pending) await ctx.runMutation(internal.apiIdempotency.settle, { ...pending, committed: false });
      throw new ConvexError(companyAdded ? `${newCompany!.name} was added, but the person wasn't: ${error.message}` : error.message);
    }
    throw error;
  }
  if (pending) await ctx.runMutation(internal.apiIdempotency.settle, { ...pending, committed: true });
  if (companyAdded || (args.object === "account" && result.upserted > 0)) {
    // The register has already committed. A checklist outage must not report a failed save.
    await ctx.runMutation(internal.onboarding.markStep, { orgId: caller.orgId, stepId: "add_records" })
      .catch(() => console.warn("Could not record onboarding progress after an account save"));
  }
  return result;
}

const bulkResult = v.object({
  streamId: v.string(),
  result: v.object({
    status: v.string(), errors: v.optional(v.array(v.object({ field: v.string(), message: v.string(), rule: v.optional(v.string()), retryable: v.optional(v.boolean()) }))),
    /** The version the change left the record at, or with `conflict` the version it is at. */
    version: v.optional(v.number()), expectedVersion: v.optional(v.number()),
  }),
});

/** One row's refusal in a change of several, from what its write threw. */
export function rowRefusal(cause: unknown): { status: "invalid"; errors: Array<{ field: string; message: string }> } {
  const data: unknown = cause instanceof ConvexError ? cause.data : null;
  const errors = data && typeof data === "object" && Array.isArray((data as { errors?: unknown }).errors) ? (data as { errors: Array<{ field: string; message: string }> }).errors : null;
  return { status: "invalid", errors: errors ?? [{ field: "", message: typeof data === "string" ? data : cause instanceof EditConflictError ? "Someone changed it since" : "Could not save this record" }] };
}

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
    /** What fields an update sets must still hold, so a change someone made since the caller read them is kept. */
    expect: v.optional(v.record(v.string(), v.union(v.string(), v.null()))),
    /** This update puts back what an earlier one changed: nobody is told accounts are theirs. */
    undo: v.optional(v.boolean()),
    /** One record's archive or restore only: the version it must be at, 0 for a row with no stream yet. */
    expectedVersion: v.optional(v.number()),
    ...rehearseArg,
  },
  returns: v.object({ results: v.array(bulkResult), unprocessed: v.array(v.string()) }),
  handler: async (real, args) => {
    // Editing a record can call paid providers and other actions: only an archive or a restore is rehearsed.
    if (args.rehearse && args.op === "update") throw rehearsed();
    const ctx = args.rehearse ? rehearsalCtx(real) : real;
    if (args.ids.length > BULK_MAX) throw new ConvexError(`Save at most ${BULK_MAX} records at a time`);
    if (args.op === "update" && !args.values) throw new ConvexError("An update needs values");
    if (args.expect && args.op !== "update") throw new ConvexError("expect applies to an update");
    if (args.expectedVersion !== undefined && (args.op === "update" || args.ids.length !== 1)) throw new ConvexError("expectedVersion applies to one record's archive or restore");
    const caller = await requireCaller(ctx);
    requireRowAccess(caller.access, args.object, args.op === "update" ? "edit" : "delete", null);
    // Whether a record holds an expected value is an answer about that field: only for one this update may set, refused before any row is read.
    if (args.expect) {
      if (Object.keys(args.expect).some((field) => !Object.hasOwn(args.values!, field))) throw new ConvexError("expect names only fields the update sets");
      refuseLockedWrite(caller.access, args.object, Object.keys(args.expect));
    }
    if (args.op !== "update" && !can(caller, "deals.write")) {
      throw new ConvexError(`Only admins and managers can ${args.op === "delete" ? "archive" : "restore"} ${args.object === "account" ? "companies" : "people"}`);
    }
    // A field nobody edits (a person's triage status among them) is refused for the whole selection, before any row is read.
    const unknown = partyFieldErrors(args.object, Object.keys(args.values ?? {}));
    if (unknown.length) throw new ConvexError(unknown.map((e) => e.message).join("; "));
    const client = clientFor(ctx);
    // Asked once for the selection, and refused for all of it before any row is read, as a field nobody edits is.
    const handedOver = await handedOverFor(client, args.object, Object.keys(args.values ?? {}));
    const handover = handoverRefusal(args.object, Object.keys(args.values ?? {}), handedOver);
    if (handover) throw new ConvexError(handover);
    const orgId = caller.orgId as Id<"organizations">;
    const ids = [...new Set(args.ids)];
    // The register row each write must read first (objects.rowsNeeded), in one query for the whole selection: a row
    // nobody has worked, which its stream starts from, or one whose owner only the register knows.
    const { needs, access } = await ctx.runQuery(internal.objects.rowsNeeded, { orgId, userId: caller.userId as Id<"users">, object: args.object, ids });
    const saved = await handingOver(ctx, caller, { object: args.object, ids, values: args.op === "update" ? args.values : undefined, tell: !args.undo });
    const results: Array<Infer<typeof bulkResult>> = [];
    let unsettled = false;
    for (const [i, id] of ids.entries()) {
      try {
        if (args.op === "update") {
          const out = await editRecord(ctx, caller, { object: args.object, id, patch: args.values!, idempotencyKey: `${args.batchKey}:${id}`, ...(args.expect ? { expect: args.expect } : {}) }, "edit", { needsRow: needs[i] ?? null, access, handedOver });
          unsettled ||= !out.settled;
          results.push({ streamId: id, result: { status: "applied", version: out.version } });
          continue;
        }
        const out = await writeLifecycle(ctx, client, caller, { object: args.object, id, op: args.op, rowId: needs[i] ?? null, ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}) });
        const { message, ...answer } = out;
        results.push({ streamId: id, result: out.status === "invalid" ? { status: "invalid", errors: [{ field: "", message: message ?? "Not saved" }] } : answer });
      } catch (cause) {
        results.push({ streamId: id, result: rowRefusal(cause) });
      }
    }
    await saved(results.flatMap((r) => (r.result.status === "applied" ? [r.streamId] : [])));
    // The projector writes each entry back to its row; wait for it once, so the list the caller reloads is current.
    // The writes are committed: a wait that fails is logged, and the results still answer.
    if (!args.rehearse && (args.op !== "update" || unsettled)) {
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
 * Whether the record service's projector owns `object`'s handed-over fields, asked only when `fields` names one
 * (objects.ts handoverRefusal: a write of one is refused until it does). Unknown reads as not yet. The fake client has
 * no projector: its reads lay a worked record's stream over its row (convexFakeStore), so the stream owns the field
 * there, as it does once the projector does.
 */
export async function handedOverFor(client: Pick<RecordClient, "mode" | "contractVersion">, object: string, fields: readonly string[]): Promise<boolean | undefined> {
  if (!fields.some((field) => isHandedOver(object, field))) return undefined;
  return client.mode !== "http" || atLeastVersion(await client.contractVersion(), HANDOVER_CONTRACT);
}

const defined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, x]) => x !== undefined && x !== null));

/** The fields of a record-service account a ledger stream starts from. */
export function recordSnapshotOf(row: AccountRow): RecordAccountSnapshot {
  const { id, domain, name, updatedAt, industry, employees, country, linkedinUrl, status, ownerId, phone } = row;
  return { id, domain, name, updatedAt, ...defined({ industry, employees, country, linkedinUrl, status, ownerId, phone }) };
}

/** The fields of a record-service contact a ledger stream starts from. */
export function contactSnapshotOf(row: ContactRow): RecordContactSnapshot {
  const { id, fullName, updatedAt, email, title, linkedinUrl, emailStatus, phone } = row;
  return { id, fullName, updatedAt, ...defined({ email, title, linkedinUrl, emailStatus, phone }) };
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
  // The service trims an id before it looks it up, and a stream is keyed by the id as sent: a padded one would start a second stream for the row.
  const valid = id !== "" && id === id.trim() && id.length <= 64;
  const row = !valid ? null : object === "account" ? await client.get(orgId, id).then((detail) => detail?.account ?? null) : await client.getContact(orgId, id);
  if (!row) throw new ConvexError(missing ?? `${object === "account" ? "Account" : "Contact"} not found`);
  return registerReadOf(object, row);
}

/** Wait until the record service's projector has written the ledger back to the register, so a list read next shows it. */
export async function waitForProjector(ctx: ActionCtx, client: Pick<RecordClient, "mode" | "nudgeProjector">, orgId: string, signal?: AbortSignal): Promise<void> {
  if (client.mode !== "http") return;
  const heads = await ctx.runQuery(internal.ledgerFeed.shardHeadsOf, { orgId: orgId as Id<"organizations"> });
  await client.nudgeProjector(orgId, heads, process.env.CONVEX_SITE_URL, { wait: true, signal });
}

/** The register id of a company or person on its ledger stream, waiting for the record service to make or match its row; null when it has none. Throws while the service can't say, or after `timeoutMs`. */
export const idOfStream = internalAction({
  args: { orgId: v.string(), object: v.union(v.literal("account"), v.literal("contact")), stream: v.string(), timeoutMs: v.number() },
  handler: async (ctx, { orgId, object, stream, timeoutMs }): Promise<string | null> => {
    const client = clientFor(ctx);
    const signal = AbortSignal.timeout(timeoutMs);
    const find = async () => (await client.registerIds(orgId, object, [stream], signal)).get(stream) ?? null;
    const id = await find();
    if (id) return id;
    await waitForProjector(ctx, client, orgId, signal);
    return find();
  },
});

/**
 * The rest of an edit whose record's history is too large to convert in one transaction (objects.ts writeParty
 * `deferred`, docs/object-contract.md Appendix D "Records with oversized histories"): the mutation wrote it to `facts`
 * only, so no entry reaches the projector, and the register row, still unlinked, takes its scalar fields here (POST
 * records/edit, under the operation's key and `:deferred`). The record's version is its stream's, which has no entries,
 * and its save is shard 0, seq 0: no ledger entry for a list to wait on, so a reader waits for nothing. Kept until
 * records:countOversizedHistories counts none on dev.
 */
export async function writeDeferred(
  ctx: ActionCtx, caller: { orgId: string; userId: string }, object: "account" | "contact",
  out: { id: string; streamId: string; key: string }, patch: RecordPatch,
): Promise<{ status: "applied"; id: string; streamId: string; version: number; shard: number; seq: number }> {
  const editable: readonly string[] = object === "account" ? EDITABLE_ACCOUNT_FIELDS : EDITABLE_CONTACT_FIELDS;
  const fields = Object.fromEntries(Object.entries(patch).filter(([field, value]) => editable.includes(field) && (value === null || typeof value === "string" || typeof value === "number"))) as Record<string, string | number | null>;
  if (Object.keys(fields).length) await clientFor(ctx).edit(caller.orgId, { object, id: out.id, patch: fields, idempotencyKey: `${out.key}:deferred`, actorId: caller.userId });
  return { status: "applied", id: out.id, streamId: out.streamId, version: 0, shard: 0, seq: 0 };
}

/**
 * A person's edit of a company or person made from an action (docs/object-contract.md W5, W6): bulk edits, an approved
 * proposal (`expect`), research's enrichment (`found`), lead conversion. It commits in one Convex transaction
 * (objects.writeFor), which seeds the stream of a row nobody has worked from the row read here first. The row is read
 * only when that transaction needs it (`needsRow`, the register id objects.rowsNeeded named, else it asks): a row with
 * no stream, or one whose owner only the register knows, judged for a role that sees only some records. What needs no
 * record is refused before any row is read (objects.ts partyFieldErrors, handoverRefusal). With `op` the caller's
 * role, row and field locks are checked, in the transaction, against the record as it stands; without it (lead
 * conversion's own records) none is. One access judges the whole edit: the member's as it stands now
 * (objects.rowsNeeded, or `access` a caller read the same way), for the references it admits.
 *
 * Throws a refusal, EditConflictError for an `expect` the record no longer holds, and version_conflict for a stale
 * `expectedVersion`. `settled`: the register row already shows the edit (`settle` waits for the projector; an oversized
 * history's row took it directly).
 */
export async function editRecord(
  ctx: ActionCtx, caller: { orgId: string; userId: string; access?: Access }, args: RecordEditArgs, op?: "edit",
  opts: { needsRow?: string | null; access?: Access | null; settle?: boolean; handedOver?: boolean } = {},
): Promise<{ version: number; settled: boolean }> {
  const client = clientFor(ctx);
  const orgId = caller.orgId as Id<"organizations">;
  const userId = caller.userId as Id<"users">;
  const fields = Object.keys(args.patch);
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
  const unknown = partyFieldErrors(args.object, fields);
  // Named by field, so a bulk edit reports each (bulkRegister) and the record API answers 422.
  if (unknown.length) throw new ConvexError({ code: "validation_failed", message: unknown.map((e) => e.message).join("; "), errors: unknown });
  // A caller that asked already (bulkRegister, once for its selection) passes the answer.
  const handedOver = "handedOver" in opts ? opts.handedOver : await handedOverFor(client, args.object, fields);
  const handover = handoverRefusal(args.object, fields, handedOver);
  if (handover) throw new ConvexError(handover);
  const rowId = target.needs[0];
  const row = rowId ? await registerRowOf(client, caller.orgId, args.object, rowId) : undefined;
  // The members and records the edit names are theirs to name (lib/recordReferences.ts).
  const admitted = access ? await admitRegisterIds(callerClient(ctx, { orgId: caller.orgId, access }), caller.orgId, args.patch) : [];
  const out = await ctx.runMutation(internal.objects.writeFor, {
    orgId, userId, object: args.object, id: args.id, values: args.patch, idempotencyKey: args.idempotencyKey, admitted,
    ...(checked ? {} : { unchecked: true }), ...(row ? { row } : {}), ...(handedOver !== undefined ? { handedOver } : {}),
    ...(args.found ? { found: args.found } : {}), ...(args.expect ? { expect: args.expect } : {}),
    ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}), ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
  });
  if (out.status === "deferred") return { version: (await writeDeferred(ctx, caller, args.object, out, args.patch)).version, settled: true };
  if (out.status === "invalid") throw new ConvexError({ code: "validation_failed", message: out.errors.map((e) => e.message).join("; ") || "Not saved", errors: out.errors });
  if (out.status === "conflict") throw args.expect === undefined && args.expectedVersion !== undefined ? versionConflict(out.version, args.expectedVersion) : new EditConflictError();
  if (opts.settle) await waitForProjector(ctx, client, caller.orgId);
  return { version: out.version, settled: opts.settle === true };
}

/**
 * Archive or restore one register row (bulkRegister) in one Convex transaction (objects.lifecycleFor), its row read
 * first when the transaction needs it (`rowId`, objects.rowsNeeded).
 */
async function writeLifecycle(
  ctx: ActionCtx, client: RecordClient, caller: ActionCaller,
  a: { object: "account" | "contact"; id: string; op: "delete" | "restore"; rowId: string | null; expectedVersion?: number },
): Promise<{ status: string; message?: string; version?: number; expectedVersion?: number }> {
  // A missing row answers as a hidden one does (requireRowAccess's "not found"), so the answer tells nothing about rows the caller may not see.
  const row = a.rowId ? await registerRowOf(client, caller.orgId, a.object, a.rowId) : undefined;
  return ctx.runMutation(internal.objects.lifecycleFor, {
    orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, object: a.object, id: a.id, op: a.op,
    ...(row ? { row } : {}), ...(a.expectedVersion !== undefined ? { expectedVersion: a.expectedVersion } : {}),
  });
}

// ───────────────────────────── Email on demand ─────────────────────────────

/** Paid email hits this workspace has used since the start of the UTC month. */
export const paidEmailHitsThisMonth = internalQuery({
  args: { orgId: v.string() },
  handler: (ctx, args): Promise<number> => paidLookupHits(ctx, args.orgId, TREG_EMAIL_ENDPOINT, Date.now()),
});

export const reserveEmailLookup = internalMutation({
  args: { orgId: v.string() },
  handler: async (ctx, args): Promise<PaidLookupLimit | null> => {
    const day = new Date().toISOString().slice(0, 10);
    const row = await ctx.db
      .query("emailLookups")
      .withIndex("by_orgId_and_day", (q) => q.eq("orgId", args.orgId).eq("day", day))
      .unique();
    if (row && row.count >= EMAIL_LOOKUPS_PER_DAY) return "daily";
    if (!await reserveEmailChecks(ctx, args.orgId)) return "shared";
    if (row) await ctx.db.patch(row._id, { count: row.count + 1 });
    else await ctx.db.insert("emailLookups", { orgId: args.orgId, day, count: 1 });
    return null;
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

/** What one lookup did. `paid` is true when a Hunter hit spent a slot of the monthly allowance; `limit_reached` means nothing was looked up, and `buyCredits` that credits would lift the limit. */
export type FindEmailOutcome =
  | { status: "found" | "not_found" | "already_has_email"; email: string | null; paid?: boolean; version?: number; emailStatus?: string }
  | { status: "limit_reached"; email: null; limit: "daily" | "monthly"; message: string; buyCredits: boolean };

/**
 * What a paid lookup reads before it spends (objects.lookupTarget): refused here when the workspace denies a lookup any
 * of `fields`, or the person was archived or merged on the ledger since the register row was read, since the write
 * would refuse it after the provider charged. The write's own refusal stays as the backstop for a race.
 */
export async function lookupPreflight(ctx: ActionCtx, contact: { id: string; stream?: string }, fields: string[], principal?: LookupPrincipal) {
  const live = await ctx.runQuery(internal.objects.lookupTarget, { id: contact.id, ...(contact.stream ? { stream: contact.stream } : {}), fields, ...(principal ? { principal } : {}) });
  if (live.status === "unreadable") throw new ConvexError("This person's history is too long to check before a lookup; nothing was looked up.");
  if (live.status !== "active") throw new ConvexError(`This person was ${live.status === "deleted" ? "archived" : live.status}; nothing was looked up.`);
  return live;
}

/** After the answer the stream already holds: a lookup the workspace denies is refused before anything is spent. */
function refuseDenied(live: { denied: string[] }) {
  if (live.denied.length) throw new ConvexError(`This workspace does not let a lookup fill ${live.denied.join(" or ")}; nothing was looked up.`);
}

/**
 * A lookup's answer written to the contact, after the provider was paid for it, in one Convex transaction
 * (objects.writeAdmitted, docs/object-contract.md W4 to W6): a person nobody worked starts their stream from the row
 * read before the lookup. A verdict alone (a miss) on a person nobody worked when it writes promotes nothing: the
 * transaction answers so (objects.ts KEPT_BY_REGISTER) and the register keeps it, the one person's write Convex still
 * sends POST records/edit (R3). Judged when it writes, not before the provider ran, so a person someone worked meanwhile
 * gets the verdict on their stream. Nothing is caught and dropped: a write that fails or is refused throws an error that names
 * what the lookup found, so the person who paid for it sees it. Returns the record's version after it (0 when only the
 * register took it).
 */
async function writeLookup(
  ctx: ActionCtx, caller: ActionCaller, contact: ContactRow,
  edit: { patch: Record<string, string | number | null>; idempotencyKey: string; found: { provider: string; callId: Id<"providerCalls"> } },
  found: string,
  automation?: AutomationLookup, nightly?: Target,
): Promise<number> {
  const failed = (message: string) => new ConvexError(`${found}, but it was not saved: ${message}`);
  const changed = "this person changed during the lookup. Reload to see their current values.";
  try {
    const client = clientFor(ctx);
    const fields = Object.keys(edit.patch);
    // An email lookup answers for a person with no email: one given while the provider ran keeps its own status.
    const expect = "emailStatus" in edit.patch ? { email: null } : undefined;
    const handedOver = await handedOverFor(client, "contact", fields);
    // Checked before the provider was called (findEmail); a release that rolled the record service back since is refused here too.
    const handover = handoverRefusal("contact", fields, handedOver);
    if (handover) throw failed(handover);
    // A person nobody worked has no ledger entry for `expect` to check: an address given meanwhile is in their row alone,
    // read by id (they may have changed company) and held to its version by the edit below.
    const now = expect && !contact.stream && !nightly ? await client.getContact(caller.orgId, contact.id) : null;
    if (now?.email && !now.stream) throw failed(changed);
    let out;
    try {
      const request = {
        object: "contact" as const, id: contact.id, values: edit.patch, idempotencyKey: edit.idempotencyKey, found: edit.found, admitted: [],
        row: registerReadOf("contact", contact), ...(handedOver !== undefined ? { handedOver } : {}), ...(expect ? { expect } : {}),
      };
      out = automation
        ? await ctx.runMutation(internal.objects.writeFor, { ...request, ...lookupPrincipal(caller), automation: automation.mark,
          ...(nightly ? { nightly, idempotencyKey: `nightly-email:${caller.orgId}:${nightly.startedAt}:${contact.id}`, expect: { email: null, emailStatus: null } } : {}),
        })
        : await ctx.runMutation(internal.objects.writeAdmitted, request);
    } catch (cause) {
      const code = cause instanceof ConvexError && typeof cause.data === "object" && cause.data !== null ? (cause.data as { code?: unknown }).code : undefined;
      if (automation?.nightly || code !== KEPT_BY_REGISTER) throw cause;
      await client.edit(caller.orgId, { object: "contact", id: contact.id, patch: edit.patch, idempotencyKey: edit.idempotencyKey, actorId: caller.userId, ...(now?.version ? { expectedVersion: now.version } : {}) });
      return 0;
    }
    if (out.status === "deferred") return (await writeDeferred(ctx, caller, "contact", out, edit.patch)).version;
    if (out.status === "invalid") throw failed(out.errors.map((e) => e.message).join("; ") || "refused");
    if (out.status === "conflict") throw failed(changed);
    if (out.status === "proposed") throw failed(`the write answered ${out.status}`);
    return out.version;
  } catch (cause) {
    if (cause instanceof ConvexError && typeof cause.data === "string" && cause.data.startsWith(found)) throw cause;
    throw failed(cause instanceof ConvexError && typeof cause.data === "string" ? cause.data : cause instanceof Error ? cause.message : String(cause));
  }
}

type LookupPrincipal = { orgId: Id<"organizations">; userId: Id<"users"> };
type AutomationLookup = {
  maxCredits: number; mark: AutomationMark;
  nightly?: {
    startedAt: number; phones: string[];
    reserve: (target: Target, ...args: Parameters<BackgroundEmail>) => ReturnType<BackgroundEmail>;
  };
};
const lookupPrincipal = (caller: ActionCaller): LookupPrincipal =>
  ({ orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users"> });

export const EMAIL_LOOKUP_CREDIT_CAP = Math.ceil(EMAIL_LOOKUP_MAX_COST_USD / CREDIT_USD);
export const PHONE_LOOKUP_CREDIT_CAP = Math.ceil(PHONE_LOOKUP_MAX_COST_USD / CREDIT_USD);

function requireLookupBudget(maxCredits: number | undefined, required: number) {
  if (maxCredits !== undefined && maxCredits < required) throw new ConvexError(`This lookup needs a cap of at least ${required} credits. Raise this step’s credit cap to run it.`);
}

/**
 * Find a contact's work email when a rep acts on it. The contact and its
 * employer domain are read from the caller's workspace (never trusted from the
 * client); the result is written back as email + emailStatus in one entry, enrichment under its providerCalls row,
 * accepted by the rep (writeLookup). A contact nobody has worked keeps a miss's status in the register only (writeLookup).
 * Refused before anything is spent when the record service's projector does not own emailStatus yet (handoverRefusal).
 * An address an email already failed at (convex/failedEmails.ts) counts as none: the lookup looks for another one, never
 * answers a failed one, and changes nothing when it finds none.
 *
 * The lookup itself runs through the provider registry (lib/providers/emailFind.ts): the workspace's own Deepline
 * account first when it connected one, which bills the workspace and so spends neither the daily reservation nor the
 * monthly allowance, then Canon's hosted treg chain on a Deepline miss, timeout or failure.
 */
export const findEmail = action({
  args: { accountId: v.string(), contactId: v.string() },
  handler: async (ctx, args): Promise<FindEmailOutcome> => findEmailAs(ctx, await requireCaller(ctx), args),
});

export async function findEmailAs(ctx: ActionCtx, caller: ActionCaller, args: { accountId: string; contactId: string }, automation?: AutomationLookup): Promise<FindEmailOutcome> {
  const principal = automation ? lookupPrincipal(caller) : undefined;
  const client = clientFor(ctx);
  // The verdict could not be saved (a record service older than HANDOVER_CONTRACT): refused before any read or spend,
  // as the write would be, so every person answers it alike, a missing or hidden one included.
  if (handoverRefusal("contact", ["emailStatus"], await handedOverFor(client, "contact", ["emailStatus"]))) {
    throw new ConvexError(`Find email is paused until the record service is updated to contract ${HANDOVER_CONTRACT}; nothing was looked up. Try again in a few minutes.`);
  }
  const reader = principal ? callerClient(ctx, caller) : client;
  const nightly = automation?.nightly;
  const read = async () => {
    const detail = await reader.get(caller.orgId, args.accountId);
    const contact = detail?.contacts.find(c => c.id === args.contactId) ??
      (nightly && detail?.contacts.length === 500 ? await reader.getContact(caller.orgId, args.contactId) : null);
    if (!detail || !contact || (nightly && contact.accountId !== args.accountId)) throw new ConvexError("Contact not found");
    return { account: detail.account, contact };
  };
  const { account, contact } = await read();
  // A paid lookup runs only on a person the caller sees and may edit (CP14), before any spend.
  requireRowAccess(caller.access, "contact", "edit", contact);
  // A role that may not write the field neither reads it here nor fills it (CP14).
  refuseLockedWrite(caller.access, "contact", ["email", "emailStatus"]);
  // The person as the ledger has them now, before any spend: a second click right after a first finds its answer.
  const live = await lookupPreflight(ctx, contact, ["email", "emailStatus"], principal);
  const email = live.resolved.includes("email") ? live.values.email ?? null : contact.email ?? null;
  // One an email already failed at is replaced when a person asks. A rule or the nightly run leaves that to them.
  const dead = email && !automation && await ctx.runQuery(internal.failedEmails.failed, { orgId: caller.orgId as Id<"organizations">, email }) ? email : null;
  if (email && !dead) return { status: "already_has_email", email, version: live.version };
  refuseDenied(live);
  requireLookupBudget(automation?.maxCredits, EMAIL_LOOKUP_CREDIT_CAP);
  if (nightly && (contact.email || contact.emailStatus || live.values.emailStatus)) throw new ConvexError("Contact already checked.");
  const target = (company: AccountRow, c: ContactRow): Target => ({
    startedAt: nightly!.startedAt, accountId: company.id, domain: company.domain, fullName: c.fullName, title: c.title ?? "",
    icpIds: company.icpIds ?? [], accountStream: company.stream, contactStream: c.stream, linkedinUrl: c.linkedinUrl,
    phones: c.phone ? [...nightly!.phones, c.phone] : nightly!.phones,
  });
  const background: BackgroundEmail | undefined = nightly && ((step, email) => nightly.reserve(target(account, contact), step, email));
  let found: FoundEmail;
  try { found = await findWorkEmail(ctx, { orgId: caller.orgId, fullName: contact.fullName, domain: account.domain, background, ...(principal ? { sources: ["deployment"] } : {}) }); }
  catch (error) {
    if (error instanceof EmailLookupLimit) return { status: "limit_reached", email: null, limit: error.limit, message: error.message, buyCredits: error.buyCredits };
    if (error instanceof ProviderUnavailable) throw new ConvexError(error.message);
    throw error instanceof TregRefusal ? new ConvexError(`Email lookup unavailable: ${error.message}`) : error;
  }
  // Nothing found: the failed address stays, with its mark.
  if (dead && !found.email) return { status: "not_found", email: null, paid: found.paid };
  if (nightly && (!found.email || found.emailStatus !== "valid")) return { status: "not_found", email: null, emailStatus: found.emailStatus };
  // A provider that filed no receipt of its own answer (treg's waterfall files one per step) is cited by one here.
  const call = found.call ?? await meter(ctx, { orgId: caller.orgId, provider: "treg", capability: "email.find", endpoint: "guess_and_verify", costMicro: 0, outcome: found.email ? "hit" : "miss" });
  // A found email is enrichment from the call, accepted by the rep who ran it: it fills an empty email and loses to
  // a CRM's, and an email another contact holds is refused in the ledger and the record service alike.
  const edit = foundEmailEdit(contact.id, new Date().toISOString().slice(0, 10), found.email, { provider: found.provider, callId: call }, found.emailStatus);
  if (dead) {
    // The old address may be a CRM's or a person's, which a lookup's never replaces: this is the asker's own edit, and says where it came from.
    const by = `Found by an email lookup (${found.provider.split(":").at(-1)}) after an email to ${dead} was not delivered`;
    try {
      const { version } = await editRecord(ctx, caller, { object: "contact", id: contact.id, patch: edit.patch, idempotencyKey: `${edit.idempotencyKey}:${call}`, expect: { email: dead }, evidence: by }, "edit", { settle: true });
      return { status: "found", email: found.email, paid: found.paid, version, emailStatus: String(edit.patch.emailStatus) };
    } catch (cause) {
      const why = cause instanceof EditConflictError ? "this person changed during the lookup. Reload to see their current values."
        : cause instanceof ConvexError ? typeof cause.data === "string" ? cause.data : String((cause.data as { message?: unknown })?.message ?? "refused") : cause instanceof Error ? cause.message : String(cause);
      throw new ConvexError(`Found ${found.email}, but it was not saved: ${why}`);
    }
  }
  const latest = nightly ? await read() : { account, contact };
  if (nightly && (latest.account.domain !== account.domain || latest.contact.fullName !== contact.fullName || latest.contact.email || latest.contact.emailStatus)) throw new ConvexError("Contact changed.");
  const version = await writeLookup(ctx, caller, latest.contact, edit, found.email ? (principal ? "Found work email" : `Found ${found.email}`) : (principal ? "No work email found" : `No work email found for ${contact.fullName}`), automation, nightly && target(latest.account, latest.contact));
  // The verdict the lookup stored (a miss may be `not_found`, or `not_checked` when nothing could check it), so a page shows what the record holds.
  return { status: found.email ? "found" : "not_found", email: found.email, paid: found.paid, version, emailStatus: String(edit.patch.emailStatus) };
}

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
  handler: async (ctx, { orgId }): Promise<PaidLookupReservation> => reservePhoneLookupSpend(ctx, orgId),
});

export const reservePaidEmailLookup = internalMutation({
  args: { orgId: v.string() },
  handler: async (ctx, { orgId }): Promise<PaidLookupReservation> => reservePaidEmailLookupSpend(ctx, orgId),
});

export const settlePaidLookup = internalMutation({
  args: { reservationId: paidLookupReservationId, hit: v.boolean(), mayHaveCharged: v.optional(v.boolean()) },
  handler: async (ctx, { reservationId, hit, mayHaveCharged }) => settlePaidLookupSpend(ctx, reservationId, hit, mayHaveCharged),
});

export type FindPhoneOutcome =
  | { status: "found" | "not_found" | "already_has_phone"; phone: string | null; version?: number }
  | { status: "limit_reached"; phone: null; limit: "daily" | "monthly"; message: string; buyCredits: boolean };

/**
 * Find a contact's phone when a rep asks for it, through the provider registry (lib/providers/phoneFind.ts): treg's
 * routed phone finder on the deployment's key, billed only on a hit. The contact and its employer domain are read
 * from the caller's workspace; a found number is written to the contact's stream as enrichment the rep accepted,
 * under its providerCalls row.
 */
export const findPhone = action({
  args: { accountId: v.string(), contactId: v.string() },
  handler: async (ctx, args): Promise<FindPhoneOutcome> => findPhoneAs(ctx, await requireCaller(ctx), args),
});

export async function findPhoneAs(ctx: ActionCtx, caller: ActionCaller, args: { accountId: string; contactId: string }, automation?: AutomationLookup): Promise<FindPhoneOutcome> {
  const principal = automation ? lookupPrincipal(caller) : undefined;
  const detail = await (principal ? callerClient(ctx, caller) : clientFor(ctx)).get(caller.orgId, args.accountId);
  const contact = detail?.contacts.find((c) => c.id === args.contactId);
  if (!detail || !contact) throw new ConvexError("Contact not found");
  // A paid lookup runs only on a person the caller sees and may edit (CP14), before any spend.
  requireRowAccess(caller.access, "contact", "edit", contact);
  // A role that may not write the field neither reads it here nor fills it (CP14).
  refuseLockedWrite(caller.access, "contact", ["phone"]);
  const live = await lookupPreflight(ctx, contact, ["phone"], principal);
  const phone = live.resolved.includes("phone") ? live.values.phone ?? null : contact.phone ?? null;
  if (phone) return { status: "already_has_phone", phone, version: live.version };
  refuseDenied(live);
  requireLookupBudget(automation?.maxCredits, PHONE_LOOKUP_CREDIT_CAP);
  const resolution = await resolveFor(ctx, caller.orgId, "phone.find");
  if (!resolution.chain.length) throw new ConvexError("Phone lookup is not configured on this deployment.");
  const reservation = await ctx.runMutation(internal.records.reservePhoneLookup, { orgId: caller.orgId });
  if ("limit" in reservation) return { status: "limit_reached", phone: null, limit: limitPeriod(reservation.limit), message: lookupLimitMessage("phone", reservation.limit), buyCredits: creditsLift(reservation.limit) };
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
    await ctx.runMutation(internal.records.settlePaidLookup, { reservationId: reservation.reservationId, hit: false, mayHaveCharged: !(err instanceof TregRefusal) });
    throw err instanceof TregRefusal ? new ConvexError(`Phone lookup unavailable: ${err.message}`) : err;
  }
  await ctx.runMutation(internal.records.settlePaidLookup, { reservationId: reservation.reservationId, hit: Boolean(result.phone), mayHaveCharged: result.charged });
  const call = result.call;
  if (result.phone) {
    // Enrichment the rep accepted: it fills the empty phone and loses to a CRM's.
    const edit = { patch: { phone: result.phone }, idempotencyKey: `find-phone:${contact.id}:${day}:${result.phone}`, found: { provider: result.provider, callId: call } };
    return { status: result.status, phone: result.phone, version: await writeLookup(ctx, caller, contact, edit, principal ? "Found phone number" : `Found ${result.phone}`, automation) };
  }
  return { status: result.status, phone: result.phone };
}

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
      // The time the register last wrote emailStatus itself, never the row's: another column's write moves `updatedAt`
      // without saying anything about this field. Unset, the register never recorded a write of it: 0, older than any
      // value the stream holds, so it is copied only onto a stream that has none.
      if (c?.stream) rows.push({ recordId: c.id, streamId: c.stream, emailStatus: c.emailStatus ?? null, at: c.fieldUpdatedAt?.emailStatus ?? 0 });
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
const SETTLED = new Set(["copied", "same", "held", "equal", "none", "fits", "unknown", "cleared"]);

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
  ctx: ActionCtx, a: EmailStatusRunArgs, name: "backfillContactEmailStatus" | "checkContactEmailStatus" | "checkStaleEmailStatus" | "clearStaleEmailStatus",
  visit: (orgId: Id<"organizations">, rows: RegisterEmailStatus[]) => Promise<RowOutcome[]>,
): Promise<EmailStatusTotals & { done: boolean }> {
  const totals: EmailStatusTotals = a.totals ?? { counts: {}, samples: [], failedOrgs: [] };
  const next = internal.records[name];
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

/**
 * How many worked contacts show an emailStatus given for an address they no longer have (issue #2098), before a changed
 * address cleared it. It reads only and logs `checkStaleEmailStatus done {...}`: `stale` ones are sampled by id.
 * `unknown` ones stay as they are, most of them copies of a register row whose status the history cannot date.
 */
export const checkStaleEmailStatus = internalAction({
  args: emailStatusRunArgs,
  handler: async (ctx, a): Promise<EmailStatusTotals & { done: boolean }> => runEmailStatuses(ctx, a, "checkStaleEmailStatus", async (orgId, rows) => {
    const out: RowOutcome[] = [];
    await resubmitSplitting(rows, (left) => ctx.runQuery(internal.canon.staleEmailStatuses, { orgId, rows: left }), out);
    return out;
  }),
});

/** Clear the statuses checkStaleEmailStatus counts as `stale`, so those addresses read as unchecked. Resumable; a second run clears none. */
export const clearStaleEmailStatus = internalAction({
  args: emailStatusRunArgs,
  handler: async (ctx, a): Promise<EmailStatusTotals & { done: boolean }> => runEmailStatuses(ctx, a, "clearStaleEmailStatus", async (orgId, rows) => {
    const out: RowOutcome[] = [];
    await resubmitSplitting(rows, (left) => ctx.runMutation(internal.canon.clearStaleEmailStatuses, { orgId, rows: left }), out);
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

/** Records countOversizedHistories samples by id. */
const OVERSIZED_SAMPLES = 20;

const oversizedTotals = v.object({
  /** Companies and people with facts and no ledger entries yet: an edit of one converts its history first. */
  unconverted: v.number(),
  /** Of those, the ones whose history no one transaction converts: an edit of one takes the deferred path (writeDeferred). */
  oversized: v.number(),
  byObject: v.record(v.string(), v.number()),
  samples: v.array(v.object({ orgId: v.string(), entityId: v.string(), object: v.string(), attributes: v.number(), facts: v.number(), bytes: v.optional(v.number()) })),
});
type OversizedTotals = typeof oversizedTotals.type;

/**
 * How many companies and people have a history too large to convert onto the ledger in one transaction, so an edit of
 * one is deferred (docs/object-contract.md Appendix D: the deferred path stays until this counts none on dev), with up
 * to 20 sample stream ids. It reads only, across every workspace: one page of canon.oversizedHistoryPage per
 * invocation, scheduling the next, as countContactStatus does. The last logs `countOversizedHistories done {...}` and
 * returns the totals with `done: true`.
 */
export const countOversizedHistories = internalAction({
  args: { lastEntity: v.optional(v.string()), totals: v.optional(oversizedTotals) },
  handler: async (ctx, a): Promise<OversizedTotals & { done: boolean }> => {
    const totals: OversizedTotals = a.totals ?? { unconverted: 0, oversized: 0, byObject: {}, samples: [] };
    const page = await ctx.runQuery(internal.canon.oversizedHistoryPage, a.lastEntity !== undefined ? { lastEntity: a.lastEntity } : {});
    totals.unconverted += page.unconverted;
    for (const record of page.oversized) {
      totals.oversized++;
      totals.byObject[record.object] = (totals.byObject[record.object] ?? 0) + 1;
      if (totals.samples.length < OVERSIZED_SAMPLES) totals.samples.push(record);
    }
    if (page.isDone) {
      console.log(`countOversizedHistories done ${JSON.stringify(totals)}`);
      return { ...totals, done: true };
    }
    await ctx.scheduler.runAfter(0, internal.records.countOversizedHistories, { lastEntity: page.lastEntity!, totals });
    return { ...totals, done: false };
  },
});
