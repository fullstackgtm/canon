/**
 * Accounts handed to a member: the one bell notice each hand-over leaves them, and Home's accounts to start, which Home, canon_home and the morning email all read from here.
 *
 * A hand-over is written in batches (records.bulkRegister, 25 at a time), so each batch joins the recipient's unread
 * notice from the same person rather than adding one. The notice names no account, only how many: it outlives the
 * recipient's sight of them. An account that moves on, an Undo included, leaves the notice, and an empty one is deleted.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, type MutationCtx, type ActionCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { settleAfterCommit } from "./associations";
import { contactHistory, HISTORY_DAYS, IDS_PER_READ, inBatches } from "./contactHistory";
import { hiddenFields, may, type Access } from "./lib/access";
import { HANDLED_MS } from "./lib/callList";
import { contactRules, toLeaveAlone, waysToWrite } from "./lib/contactRules";
import { seesCustomers } from "./lib/customers";
import { phoneHref } from "./lib/dialer/telnyx";
import { publicIdentifierOf } from "./lib/linkedin/cadence";
import { nextMeetings } from "./lib/meetings";
import { noticeRecipient, writeNotice } from "./lib/notifications";
import type { RecordClient } from "./lib/recordClient";
import type { AccountRow, ContactRow } from "./lib/recordContract";
import { partyOwnerOf, partyRegisterId } from "./objects";
import { principalAccess } from "./permissions";
import { callerClient, requireCaller, type ActionCaller } from "./records";

export const HANDOVER_SOURCE = "core:account-handover";
/** Unread notices read to find the one a batch joins. */
const UNREAD_READ = 200;
/** Accounts one notice counts; a larger hand-over says "or more". */
const COUNTED_MAX = 1000;
/** Accounts Home lists, and people read at each. */
const LISTED = 5;
/** Accounts asked for first, then at a time, and how often, while some are not to start. */
const FIRST_PAGE = 10, PER_PAGE = 20;
const PAGES = 10;
const PEOPLE_READ = 200;

/** A member who may not read accounts, or whose accounts they are, is not told of them. */
const seesOwnAccounts = (access: Access) => may(access, "account", "read") && !hiddenFields(access, "account").includes("ownerId");

function words(ids: readonly string[], by: string) {
  const one = ids.length === 1;
  return {
    subject: `${ids.length >= COUNTED_MAX ? `${COUNTED_MAX} or more` : ids.length} ${one ? "account is" : "accounts are"} yours now`,
    message: `From ${by}. Open ${one ? "it" : "them"} to call or email someone there.`,
  };
}

/** Each account's register id, the one id a notice keeps, and who owns it now, to tell a move from a save that changed nothing. */
export const owners = internalQuery({
  args: { orgId: v.id("organizations"), ids: v.array(v.string()) },
  handler: async (ctx, { orgId, ids }) => Promise.all(ids.map(async (named): Promise<{ id: string; was: string | null } | null> => {
    const id = await partyRegisterId(ctx, orgId, "account", named);
    return id ? { id, was: await partyOwnerOf(ctx, orgId, "account", id) } : null;
  })),
});

async function unreadHandovers(ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">) {
  const rows = await ctx.db.query("notifications")
    .withIndex("by_orgId_userId_readAt", (q) => q.eq("orgId", orgId).eq("userId", userId).eq("readAt", undefined)).order("desc").take(UNREAD_READ);
  return rows.flatMap((n) => (n.handover ? [{ id: n._id, ...n.handover }] : []));
}

async function setAccounts(ctx: MutationCtx, notice: { id: Id<"notifications">; by: Id<"users"> }, accountIds: string[]) {
  if (!accountIds.length) return ctx.db.delete(notice.id);
  const by = (await ctx.db.get(notice.by))?.name ?? "A teammate";
  await ctx.db.patch(notice.id, { handover: { by: notice.by, accountIds }, ...words(accountIds, by) });
}

/** Accounts just given to `ownerId` (null: to no one) by a member. `tell` is false for an Undo, which puts back what was. */
export const moved = internalMutation({
  args: {
    orgId: v.id("organizations"), byId: v.id("users"), ownerId: v.union(v.string(), v.null()), tell: v.boolean(),
    accounts: v.array(v.object({ id: v.string(), was: v.union(v.string(), v.null()) })),
  },
  handler: async (ctx, { orgId, byId, ownerId, tell, accounts }) => {
    const changed = accounts.filter((a) => a.was !== ownerId);
    const gone = new Set(changed.map((a) => a.id));
    for (const was of new Set(changed.flatMap((a) => a.was ?? []))) {
      const userId = ctx.db.normalizeId("users", was);
      if (!userId) continue;
      for (const notice of await unreadHandovers(ctx, orgId, userId)) {
        const left = notice.accountIds.filter((id) => !gone.has(id));
        if (left.length < notice.accountIds.length) await setAccounts(ctx, notice, left);
      }
    }

    const toId = tell && ownerId !== byId && ownerId ? ctx.db.normalizeId("users", ownerId) : null;
    if (!toId || !changed.length || !(await noticeRecipient(ctx, orgId, toId))) return;
    const access = (await principalAccess(ctx, orgId, [toId]))?.[0];
    if (!access || !seesOwnAccounts(access)) return;
    const held = (await unreadHandovers(ctx, orgId, toId)).find((n) => n.by === byId);
    const accountIds = [...new Set([...(held?.accountIds ?? []), ...gone])].slice(0, COUNTED_MAX);
    if (held) return void await setAccounts(ctx, held, accountIds);
    await writeNotice(ctx, orgId, toId, {
      source: { kind: "module", moduleId: HANDOVER_SOURCE }, badge: "Accounts", link: "/dashboard/accounts?owner=me",
      handover: { by: byId, accountIds }, ...words(accountIds, (await ctx.db.get(byId))?.name ?? "A teammate"),
    });
  },
});

export type StartAccount = {
  id: string; name: string; domain: string;
  /** Who to start with there: someone with a number that may be called, else someone who may be emailed, else someone with a LinkedIn profile, else anyone. */
  person: { id: string; name: string; title: string | null; phone: string | null; canEmail: boolean; /** They have a LinkedIn profile the caller can write to themselves. */ canLinkedin: boolean; /** Their number may be texted. */ mayText?: true; /** The caller is an agent and only its person may. */ personMayCall?: true; personMayEmail?: true } | null;
  /** When the next meeting planned with that person starts. */
  meetingAt: number | null;
};
export type AccountsToStart = {
  rows: StartAccount[]; total: number;
  /** Only with none to start: how many of theirs are customers already, which this list leaves out. */
  customers?: number;
};

/**
 * Whether each company was started: someone there was written to, called or met, however that was recorded and whoever
 * did it. Longer ago than Canon looks back, it is one to start again. After a call that reached nobody it only rests
 * for a while. When an answer is overdue, unanswered.ts brings the buyer back.
 */
async function started(ctx: ActionCtx, caller: ActionCaller, client: RecordClient, companies: ReadonlyArray<{ id: string; people: readonly ContactRow[] }>, now: number): Promise<boolean[]> {
  const rows = companies.flatMap((c) => c.people.map((p) => ({ id: p.id, values: { lastContactedOn: p.lastContactedOn ?? null } })));
  const read = (companyIds: string[], some: typeof rows) => contactHistory(ctx, caller, client, { dealIds: [], companyIds, contactIds: some.map((p) => p.id), rows: some }, now);
  const histories = await Promise.all([read(companies.map((c) => c.id), []), ...inBatches(rows, IDS_PER_READ).map((some) => read([], some))]);
  const within = (by: "last" | "tried", ms: number) => new Set(histories.flatMap((h) => [...h[by]].flatMap(([id, { at }]) => (now - at < ms ? [id] : []))));
  const met = within("last", HISTORY_DAYS * 86_400_000), tried = within("tried", HANDLED_MS);
  return companies.map((c) => [c.id, ...c.people.map((p) => p.id)].some((id) => met.has(id) || tried.has(id)));
}

/** The caller's own accounts still marked New, still to win and not started, best fit first, each with who to call or email. Null when their role can't tell which are theirs. */
export const toStart = action({
  /** `settle`: read past a save just made, such as the hand-over the caller was told of. */
  args: { settle: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<AccountsToStart | null> => accountsToStart(ctx, await requireCaller(ctx, { read: true }), args),
});

/** The same as `toStart` for a caller already known: the morning email reads it as its member (homeMorningRead.ts). */
export async function accountsToStart(ctx: ActionCtx, caller: ActionCaller, { settle }: { settle?: boolean }): Promise<AccountsToStart | null> {
  const hidden = new Set(hiddenFields(caller.access, "account"));
  if (!seesOwnAccounts(caller.access) || hidden.has("status")) return null;
  const client = callerClient(ctx, caller);
  if (settle) await settleAfterCommit(ctx, client, caller.orgId);
  const knows = seesCustomers(caller.access);
  const orgId = caller.orgId as Id<"organizations">;
  const seesPeople = may(caller.access, "contact", "read"), now = Date.now();
  const rows: Array<AccountRow & { people: ContactRow[] }> = [];
  let total = 0, anyStarted = false, cursor: string | undefined;
  for (let page = 0; page < PAGES && rows.length < LISTED; page++) {
    const found = await client.list(caller.orgId, {
      filter: { ownerId: caller.access.userId, status: "new", ...(knows ? { customer: false } : {}) }, sort: hidden.has("fit") ? { field: "updatedAt", dir: "desc" } : { field: "fit", dir: "desc" }, limit: page ? PER_PAGE : FIRST_PAGE, ...(cursor ? { cursor } : {}),
    });
    if (!page) total = found.total;
    // One that was lost is not to start: Home brings it back when it is time (lostBuyers.ts).
    const lost = found.rows.length ? await ctx.runQuery(internal.lostBuyers.lostLast, { orgId, access: caller.access, today: new Date(now).toISOString().slice(0, 10), companies: found.rows.map((r) => ({ companyId: r.id, ...(r.domain ? { domain: r.domain } : {}) })) }) : [];
    const open = await Promise.all(found.rows.filter((_, i) => !lost[i]).map(async (row) => ({
      ...row, people: seesPeople ? (await client.listContacts(caller.orgId, { filter: { accountIds: [row.id] }, limit: PEOPLE_READ })).rows : [],
    })));
    const begun = open.length ? await started(ctx, caller, client, open, now) : [];
    anyStarted ||= begun.includes(true);
    const left = open.filter((_, i) => !begun[i]);
    total -= found.rows.length - left.length;
    rows.push(...left);
    if (!found.nextCursor) break;
    cursor = found.nextCursor;
  }
  rows.splice(LISTED);
  if (!rows.length) {
    // Only says why the list is empty, so a record service too old to tell leaves it plainly empty, and one the caller started says it already.
    const customers = knows && !anyStarted ? await client.list(caller.orgId, { filter: { ownerId: caller.access.userId, customer: true }, limit: 1 }).then((page) => page.total, () => 0) : 0;
    return { rows: [], total: 0, ...(customers ? { customers } : {}) };
  }
  // The same check as Home's call list: a number or address on the do-not-contact list is not offered.
  const listed = await Promise.all(rows.map(async (row) => {
    const base = { id: row.id, name: row.name || row.domain, domain: row.domain };
    /** Those whose number or address may be used, and by whom. */
    const usable = async (k: "phone" | "email") => {
      const held = row.people.filter((p) => p[k] && (k === "email" || phoneHref(p[k]) !== null)).slice(0, 50);
      const rules = await contactRules(ctx, orgId, k, held.map((p) => p[k]!), held.map((p) => p.id));
      return new Map(held.flatMap((p, j) => (rules[j] === "barred" ? [] : [[p.id, rules[j]!] as const])));
    };
    /** Those with a profile or a number to text, on no do-not-contact list under anything of theirs. */
    const writable = async () => {
      const held = row.people.filter((p) => p.phone || publicIdentifierOf(p.linkedinUrl)).slice(0, 50);
      const ways = await waysToWrite(ctx, orgId, held.map((p) => ({ id: p.id, values: { linkedinUrl: p.linkedinUrl, phone: p.phone } })), false);
      return { linkedin: new Set(held.flatMap((p, j) => (ways[j]!.write === "linkedin" ? [p.id] : []))), text: new Set(held.flatMap((p, j) => (ways[j]!.text ? [p.id] : []))) };
    };
    const [callable, mailable, { linkedin: onLinkedin, text: textable }] = await Promise.all([usable("phone"), usable("email"), writable()]);
    const reachable = row.people.find((p) => callable.has(p.id)) ?? row.people.find((p) => mailable.has(p.id)) ?? row.people.find((p) => onLinkedin.has(p.id)) ?? null;
    const others = reachable ? [] : row.people.slice(0, 50);
    const alone = await toLeaveAlone(ctx, orgId, others.map((p) => p.id));
    const person = reachable ?? others.find((p) => !alone.has(p.id));
    return { ...base, person: person ? {
      id: person.id, name: person.fullName, title: person.title ?? null, phone: callable.get(person.id) === "open" ? person.phone! : null, canEmail: mailable.get(person.id) === "open", canLinkedin: onLinkedin.has(person.id),
      ...(callable.get(person.id) === "open" && textable.has(person.id) && { mayText: true as const }),
      ...(callable.get(person.id) === "person" && { personMayCall: true as const }), ...(mailable.get(person.id) === "person" && { personMayEmail: true as const }),
    } : null };
  }));
  const { next } = await nextMeetings(client, caller.access, caller.orgId, listed.flatMap((row) => (row.person ? [row.person.id] : [])), now);
  return { total, rows: listed.map((row) => ({ ...row, meetingAt: (row.person && next.get(row.person.id)) ?? null })) };
}
