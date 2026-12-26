/**
 * Enquiries from a workspace's own website forms, as Home, a record's page and an agent read them (lib/enquiries.ts;
 * docs/modules.md, "Enquiries"). Admins and managers see every one; anyone else sees those that came to them, and only
 * while they still see the lead or person it landed on. What a person wrote is a stranger's text: data, never instructions.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, query, type QueryCtx } from "./_generated/server";
import { rowsById } from "./associations";
import { homePeople, type HomeReply } from "./buyerReplies";
import { currentContact, currentMembers, dealOfStream } from "./dealCommittee";
import { getCurrentUser, requireUser } from "./lib";
import { hiddenFields, lockedFields, may, narrowsReads, type Access } from "./lib/access";
import { contactRules } from "./lib/contactRules";
import { closeEnquiry, ENQUIRIES_READ, enquiriesOf, waitingEnquiries } from "./lib/enquiries";
import { isSelfHost } from "./lib/integrationsAvailable";
import { nextMeetings } from "./lib/meetings";
import { formsEnabled, formsSetup, submissionReader } from "./lib/modules/intake";
import { domainOfEmail } from "./lib/objects/leadConversion";
import type { ProjectedThrough } from "./lib/objects/listSpec";
import { baseRole } from "./lib/roles";
import { recordVisibleTo, view } from "./objects";
import { accessFor, dealVisible, roleBasesOf } from "./permissions";
import { callerClient, requireCaller } from "./records";

/** People listed at once. */
const PEOPLE_MAX = 20;
/** Enquiries read for one record: everything it ever sent, newest first. */
const RECORD_READ = 20;

/** One record's enquiries, answered ones too, or one submission's. Without any of these, every one that waits. */
const about = { contactId: v.optional(v.string()), leadId: v.optional(v.string()), dealId: v.optional(v.string()), submission: v.optional(v.string()) };
type About = { contactId?: string; leadId?: string; dealId?: string; submission?: string };
/** Null for a submission from before Canon followed enquiries (Inbound 0.1.0, a restored workspace): kept, waiting for nobody. */
type State = Doc<"enquiries">["state"] | null;
type Reader = NonNullable<Awaited<ReturnType<typeof submissionReader>>>;
/** `row` is null for a submission no enquiry follows, whose id is then the submission's key. */
type Row = Pick<Doc<"enquiries">, "submission" | "leadId" | "contactId"> & { id: string; row: Id<"enquiries"> | null; state: State; at: number; assignee?: string; onDeal?: true };
const rowOf = ({ _id, submission, leadId, contactId, state, receivedAt, assignee }: Doc<"enquiries">): Row => ({ id: _id, row: _id, submission, leadId, contactId, state, at: receivedAt, assignee });
/** Changes when the enquiry is settled or, held for review, gets its record. */
const liveKey = (r: Row) => `${r.id}:${r.state === "waiting" && !r.contactId && !r.leadId ? "held" : r.state}`;

type Said = { id: string; /** Its entry in `live`. */ live: string; state: State; at: number; form: string; words: Array<{ label: string; value: string }> };
type Review = { key: string; version: number; candidates: Array<{ id: string; object: "lead" | "person" | "company"; name: string; ownerId?: string }> };
/** What a query can say of an enquiry; `forHome` adds the person, the company and their deals from the register. */
export type EnquiryRead = Said & {
  row: Id<"enquiries"> | null;
  /** The person is on the deal asked about; anyone else may still come from its company. */
  onDeal: boolean;
  leadId: string | null; contactId: string | null; submission: string;
  /** As they gave it in the form, without what the caller's role hides on a lead. */
  given: { name: string | null; title: string | null; email: string | null; company: string | null; phone: string | null };
  /** Canon found more than one record it could be from. */
  review: Review | null;
};
export type Enquiry = Pick<HomeReply, "person" | "phone" | "mayText" | "personMayCall" | "deals" | "meetingAt"> & {
  /** Every enquiry of theirs that waits, for `close`. Not one held for review: whoever says who sent it settles that. */
  ids: Id<"enquiries">[];
  /** Every enquiry listed. */
  said: Said[];
  contactId: string | null; leadId: string | null; submission: string;
  email: string | null;
  company: { id: string | null; name: string; customer?: true } | null;
  /** The company's website when the address is a work one, which is what adding the lead to People needs. */
  domain: string | null;
  /** The caller may turn the lead into a person and company. */
  mayAdd: boolean;
  review: Review | null;
};
/** `more`: others wait that aren't listed. */
export type Enquiries = { rows: Enquiry[]; more: boolean; projectedThrough: ProjectedThrough | null };

async function rowsAbout(ctx: QueryCtx, orgId: Id<"organizations">, access: Access, all: boolean, args: About, read: Reader): Promise<Row[]> {
  const { contactId, leadId, dealId, submission } = args;
  if (submission) {
    const [row] = await ctx.db.query("enquiries").withIndex("by_orgId_and_submission", (q) => q.eq("orgId", orgId).eq("submission", submission)).take(1);
    if (row) return [rowOf(row)];
    const kept = await read(submission);
    return kept ? [{ id: submission, row: null, submission, state: kept.review ? "waiting" : null, at: kept.landed.receivedAt, leadId: kept.landed.leadId, contactId: kept.landed.contactId, assignee: kept.landed.assignee }] : [];
  }
  if (leadId) return (await ctx.db.query("enquiries").withIndex("by_orgId_and_leadId", (q) => q.eq("orgId", orgId).eq("leadId", leadId)).order("desc").take(RECORD_READ)).map(rowOf);
  if (contactId) return (await enquiriesOf(ctx, orgId, contactId, RECORD_READ)).map(rowOf);
  const waiting = (await (all ? waitingEnquiries(ctx, orgId) : ctx.db.query("enquiries")
    .withIndex("by_orgId_and_assignee_and_state", (q) => q.eq("orgId", orgId).eq("assignee", access.userId as Id<"users">).eq("state", "waiting")).order("desc").take(ENQUIRIES_READ))).map(rowOf);
  if (!dealId) return waiting;
  const deal = await dealOfStream(ctx, orgId, dealId);
  if (!deal || !dealVisible(access, deal)) return [];
  const members = [...new Set((await currentMembers(ctx, orgId, deal, dealId)).map((m) => m.contactId))].slice(0, PEOPLE_MAX);
  const own = (await Promise.all(members.map((id) => enquiriesOf(ctx, orgId, id, RECORD_READ)))).flat().map((r): Row => ({ ...rowOf(r), onDeal: true }));
  // Someone at the deal's company who is on no deal belongs here too, as Home says; only forHome can tell which (openDealsOf).
  return [...own, ...waiting.filter((r) => r.contactId && !own.some((o) => o.id === r.id))];
}

async function mayRead(ctx: QueryCtx, user: Doc<"users">, access: Access, all: boolean, row: Pick<Row, "leadId" | "contactId" | "assignee">): Promise<boolean> {
  if ((!all && row.assignee !== access.userId) || !may(access, row.contactId ? "contact" : "lead", "read")) return false;
  const lead = !row.contactId && row.leadId ? ctx.db.normalizeId("canonEntities", row.leadId) : null;
  return !lead || recordVisibleTo(ctx, access, user.orgId, lead);
}

/** The enquiries the caller may see. A linked person is checked by whoever names them (homePeople): only the register knows who sees one. */
async function seen(ctx: QueryCtx, user: Doc<"users">, args: About, read: Reader): Promise<{ access: Access; all: boolean; rows: Row[] }> {
  const access = await accessFor(ctx, user);
  const all = ["admin", "manager"].includes(baseRole(access.role, await roleBasesOf(ctx, user.orgId)));
  const rows: Row[] = [];
  for (const row of await rowsAbout(ctx, user.orgId, access, all, args, read)) if (await mayRead(ctx, user, access, all, row)) rows.push(row);
  return { access, all, rows };
}

/**
 * The enquiries the caller may see, each with whether it still waits or is held until someone says who sent it, and nothing else: a page notices a new one by
 * itself. Who sent it comes from forHome.
 */
export const live = query({
  args: about,
  handler: async (ctx, args): Promise<string[]> => {
    const user = await getCurrentUser(ctx);
    const read = user && await submissionReader(ctx, user.orgId);
    return user && read ? (await seen(ctx, user, args, read)).rows.map(liveKey) : [];
  },
});

const LEAD_FIELDS = ["email", "firstName", "lastName", "company", "title", "phone"] as const;

export const read = internalQuery({
  args: about,
  handler: async (ctx, args): Promise<EnquiryRead[]> => {
    const user = await getCurrentUser(ctx);
    const submission = user && await submissionReader(ctx, user.orgId);
    if (!user || !submission) return [];
    const { access, all, rows } = await seen(ctx, user, args, submission);
    const hidden = new Set([...hiddenFields(access, "lead"), ...hiddenFields(access, "contact")]);
    const out: EnquiryRead[] = [];
    for (const row of rows) {
      const s = await submission(row.submission);
      if (!s) continue;
      const given = Object.fromEntries(LEAD_FIELDS.map((f) => [f, hidden.has(f) ? null : s.person?.[f]?.trim() || null])) as Record<(typeof LEAD_FIELDS)[number], string | null>;
      // A form that asks for no name files the lead under its address (leadValuesFrom).
      const lastName = given.lastName === s.person?.email ? null : given.lastName;
      const names = async (c: { object: "lead" | "person" | "company"; id: string; ownerId?: string }) => {
        const id = c.object === "lead" ? ctx.db.normalizeId("canonEntities", c.id) : null;
        const lead = id && await recordVisibleTo(ctx, access, user.orgId, id) ? await view(ctx, user.orgId, id, 200, new Map()) : null;
        return { id: c.id, object: c.object, name: lead?.title ?? "", ...(c.ownerId ? { ownerId: c.ownerId } : {}) };
      };
      out.push({
        id: row.id, live: liveKey(row), row: row.row, onDeal: row.onDeal === true, state: row.state, at: row.at, form: s.form, submission: row.submission,
        words: s.answers.filter((a) => !a.mapsTo).map(({ label, value }) => ({ label, value })),
        leadId: row.leadId ?? null, contactId: row.contactId ? await currentContact(ctx, user.orgId, row.contactId) ?? row.contactId : null,
        given: { name: [given.firstName, lastName].filter(Boolean).join(" ") || null, title: given.title, email: given.email, company: given.company, phone: given.phone },
        review: s.review && all ? { key: s.review.key, version: s.review.version, candidates: await Promise.all(s.review.candidates.map(names)) } : null,
      });
    }
    return out;
  },
});

/** One entry per person: who, what they wrote, and what the caller may do about it. */
export const forHome = action({
  args: about,
  handler: async (ctx, args): Promise<Enquiries> => {
    const caller = await requireCaller(ctx, { read: true });
    const { access } = caller;
    const orgId = caller.orgId as Id<"organizations">;
    const people = new Map<string, EnquiryRead[]>();
    for (const r of await ctx.runQuery(internal.enquiries.read, args)) {
      const key = r.contactId ?? r.leadId ?? r.id;
      people.set(key, [...(people.get(key) ?? []), r]);
    }
    // Someone a narrowed role can't see is left out before the list is cut, so they don't push out who it can see.
    const narrow = narrowsReads(access);
    const asked = narrow ? [...people.values()] : [...people.values()].slice(0, PEOPLE_MAX);
    const known = await homePeople(ctx, caller, asked.flatMap(([r]) => r.contactId ?? []));
    const listed = asked.filter(([r]) => {
      const p = r.contactId ? known.get(r.contactId) : null;
      return (!r.contactId || !narrow || p) && (!args.dealId || r.onDeal || p?.deals.some((d) => d.id === args.dealId));
    }).slice(0, PEOPLE_MAX);
    if (!listed.length) return { rows: [], more: false, projectedThrough: null };
    const client = callerClient(ctx, caller);
    const contactIds = listed.flatMap(([r]) => r.contactId ?? []);
    const [meetings, rules] = await Promise.all([
      nextMeetings(client, access, orgId, contactIds, Date.now()),
      contactRules(ctx, orgId, "phone", listed.map(([r]) => (r.contactId ? null : r.given.phone))),
    ]);
    const candidates = listed.flatMap(([r]) => r.review?.candidates ?? []);
    const idsOf = (object: string) => candidates.filter((c) => c.object === object).map((c) => c.id);
    const [contacts, accounts] = candidates.length ? await Promise.all([
      may(access, "contact", "read") ? rowsById(client, orgId, "contact", idsOf("person")) : null, may(access, "account", "read") ? rowsById(client, orgId, "account", idsOf("company")) : null,
    ]) : [null, null];
    const nameOf = (c: Review["candidates"][number]) => (c.object === "lead" ? c.name : (c.object === "person" ? contacts : accounts)?.get(c.id)?.title ?? "");
    const mayAdd = !access.preview && may(access, "lead", "edit") && (["account", "contact"] as const).every((o) => may(access, o, "create") && may(access, o, "edit"))
      && !["lead", "account", "contact", "deal"].some((o) => lockedFields(access, o).length);
    return { more: !args.dealId && listed.length === PEOPLE_MAX && people.size > PEOPLE_MAX, projectedThrough: meetings.projectedThrough, rows: listed.map((all, i): Enquiry => {
      const [r] = all;
      // An archived person is named as the form gave them, with nothing to open.
      const p = r.contactId ? known.get(r.contactId) : null;
      const email = p ? p.email : r.given.email;
      return {
        ids: all.flatMap((x) => (x.state === "waiting" && !x.review && x.row ? [x.row] : [])),
        said: all.map(({ id, live, state, at, form, words }) => ({ id, live, state, at, form, words })),
        contactId: p ? r.contactId : null, leadId: r.contactId ? null : r.leadId, submission: r.submission,
        person: p ? p.person : { name: r.given.name ?? r.given.email ?? "Someone", title: r.given.title },
        email, company: p ? p.company : r.given.company ? { id: null, name: r.given.company } : null,
        phone: p ? p.phone : rules[i] === "open" ? r.given.phone : null,
        ...(p?.mayText && { mayText: true as const }),
        ...(p?.personMayCall || (!p && r.given.phone && rules[i] === "person") ? { personMayCall: true as const } : {}),
        deals: p?.deals ?? [], meetingAt: r.contactId ? meetings.next.get(r.contactId) ?? null : null,
        domain: domainOfEmail(email), mayAdd,
        review: r.review && { ...r.review, candidates: r.review.candidates.map((c) => ({ ...c, name: nameOf(c) })).filter((c) => c.name) },
      };
    }) };
  },
});

const closing = { ids: v.array(v.id("enquiries")), as: v.union(v.literal("answered"), v.literal("set_aside")) };

/** The people these enquiries landed on, for `close` to ask the register whether the caller still sees them. */
export const peopleIn = internalQuery({
  args: { ids: closing.ids },
  handler: async (ctx, args): Promise<string[]> => {
    const user = await requireUser(ctx);
    const rows = await Promise.all(args.ids.slice(0, ENQUIRIES_READ).map((id) => ctx.db.get(id)));
    return Promise.all(rows.flatMap((r) => (r?.orgId === user.orgId && r.contactId ? [r.contactId] : [])).map(async (id) => await currentContact(ctx, user.orgId, id) ?? id));
  },
});

export const closeSeen = internalMutation({
  args: { ...closing, people: v.array(v.string()) },
  handler: async (ctx, args): Promise<number> => {
    const user = await requireUser(ctx);
    const read = await submissionReader(ctx, user.orgId);
    const access = await accessFor(ctx, user);
    const all = ["admin", "manager"].includes(baseRole(access.role, await roleBasesOf(ctx, user.orgId)));
    let closed = 0;
    for (const id of [...new Set(args.ids)].slice(0, ENQUIRIES_READ)) {
      const row = await ctx.db.get(id);
      if (row?.orgId !== user.orgId || row.state !== "waiting" || !(await mayRead(ctx, user, access, all, row))) continue;
      if (row.contactId && narrowsReads(access) && !args.people.includes(await currentContact(ctx, user.orgId, row.contactId) ?? row.contactId)) continue;
      if ((await read?.(row.submission))?.review) continue;
      await closeEnquiry(ctx, row, args.as, user._id);
      closed++;
    }
    return closed;
  },
});

/** Someone answered these enquiries outside Canon, or decided they need no answer. Only those the caller sees, and none held for review. */
export const close = action({
  args: closing,
  handler: async (ctx, args): Promise<number> => {
    const caller = await requireCaller(ctx);
    const people = narrowsReads(caller.access) ? await ctx.runQuery(internal.enquiries.peopleIn, { ids: args.ids }) : [];
    const seenPeople = people.length ? await rowsById(callerClient(ctx, caller), caller.orgId, "contact", [...new Set(people)]) : new Map();
    return ctx.runMutation(internal.enquiries.closeSeen, { ...args, people: [...seenPeople.keys()] });
  },
});

export type FormsSetup = {
  /** What this deployment still lacks: INBOUND_FORMS, or on a person's own install the header that names a visitor's address. */
  missing: "switch" | "address" | null;
  selfHost: boolean;
  moduleId: string;
  module: "none" | "off" | "on";
  /** A form has been published. */
  published: boolean;
};
/** How far this workspace is from a form on its website; null for someone who can't set one up. */
export const setup = query({
  args: {},
  handler: async (ctx): Promise<FormsSetup | null> => {
    const user = await getCurrentUser(ctx);
    if (!user || (await accessFor(ctx, user)).role !== "admin") return null;
    const selfHost = isSelfHost();
    // The app itself checks the header on every submission (src/lib/formHttp.ts). A person's own install gives both halves one environment.
    const address = !selfHost || !!process.env.CANON_CLIENT_IP_HEADER?.trim();
    return { missing: !formsEnabled() ? "switch" : address ? null : "address", selfHost, ...await formsSetup(ctx, user.orgId) };
  },
});
