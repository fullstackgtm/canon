/**
 * Bring in the transcript or notes of a call recorded elsewhere. `look` reads the text and says who it was with and
 * when; `bring` stores it and hands it to the importer a Granola note goes through (lib/calls/importCall.ts), as the
 * person who brought it in. The text goes to nobody's AI plan but theirs, and nothing it says is added to the CRM
 * until they accept it (convex/callSuggestions.ts).
 */
import { ConvexError, v, type Infer } from "convex/values";
import { action, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { callerClient, requireCaller, type ActionCaller } from "./records";
import { aboutRecord } from "./meetings";
import { rowsById } from "./associations";
import { hiddenFields, may } from "./lib/access";
import { resolveLlm } from "./lib/llmResolver";
import { importCall } from "./lib/calls/importCall";
import { MAX_TRANSCRIPT_CHARS } from "./lib/calls/limits";
import { domainsOf, placePeople, recordsByAddress, type OnRecord, type Placed } from "./lib/calls/match";
import { readPastedCall, type PastedCall, type PastedWhen } from "./lib/calls/pastedCall";
import { teamOf } from "./lib/calls/suggestions";
import type { RegisterListRow } from "./lib/objects/listSpec";
import { admitThenRead, meetingWordsSeen } from "./lib/scopedRecordClient";

/** Names looked up at once: a call has a handful of speakers. */
const NAMES_MAX = 50;
const DAY_MS = 86_400_000;

const source = {
  text: v.string(),
  fileName: v.optional(v.string()),
  /** The record it is brought in from. */
  about: v.optional(v.object({ object: v.union(v.literal("contact"), v.literal("account"), v.literal("deal"), v.literal("meeting")), id: v.string() })),
};
const personArg = v.object({
  name: v.optional(v.string()), email: v.optional(v.string()),
  /** A person on record (con_…). */
  contactId: v.optional(v.string()),
  ours: v.optional(v.boolean()),
});

type Given = Infer<typeof personArg>;

const str = (x: unknown) => (typeof x === "string" && x ? x : null);
const onRecord = (r: RegisterListRow): OnRecord => ({ id: r.id, name: r.title, title: str(r.values.title), email: str(r.values.email), accountId: r.accountId ?? null });

async function keyOf(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text.replace(/\s+/g, " ").trim().toLowerCase()));
  return `pasted:${[...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The text read, everyone in it placed, and the records it was brought in from. */
async function place(ctx: ActionCtx, caller: ActionCaller, args: { text: string; fileName?: string; about?: { object: "contact" | "account" | "deal" | "meeting"; id: string }; people?: Given[] }) {
  const read = readPastedCall(args.text, { ...(args.fileName ? { fileName: args.fileName } : {}), now: Date.now() });
  if (!read.ok) return read;
  // Whom the person says it was with, when the text does not: looked for like anyone it names.
  const speakers = [...read.call.speakers];
  for (const g of args.people ?? []) {
    const name = g.name?.trim() || null, email = g.email?.trim().toLowerCase() || null;
    if (g.contactId || g.ours || !(name || email)) continue;
    if (!speakers.some((s) => (name && s.name.toLowerCase() === name.toLowerCase()) || (email && s.email === email)) && !(email && read.call.emails.includes(email))) speakers.push({ name: name ?? email!, email });
  }
  const call = { ...read.call, speakers };
  const orgId = caller.orgId as Id<"organizations">;
  const userId = caller.userId as Id<"users">;
  const key = await keyOf(call.text);
  const own = `${key}:${userId}`;
  const client = callerClient(ctx, caller);
  const held = await admitThenRead(client, orgId, (admitted) => ctx.runQuery(internal.callImports.before, { orgId, userId, keys: [own, key], ...(args.about?.object === "meeting" ? { meetingId: args.about.id } : {}), admitted }));
  if (!held) throw new ConvexError("Not authenticated");
  if (args.about?.object === "meeting" && !held.meeting) throw new ConvexError("That meeting is not in the workspace any more");

  const { access } = caller;
  // Its title, unless it names someone the caller can't see: a call brought in would carry it on.
  const readable = held.meeting && (await meetingWordsSeen(client, orgId, [held.meeting.id])).get(held.meeting.id);
  const meeting = held.meeting && { ...held.meeting, title: readable ? (readable.says ?? held.meeting).title : null };
  const near: OnRecord[] = [];
  const contactIds = new Set<string>();
  const accountIds = new Set<string>();
  let dealId: string | null = null;
  const from = async (object: "contact" | "account" | "deal", id: string) => {
    const a = await aboutRecord(ctx, caller, object, id);
    near.push(...a.people.map((p) => ({ ...p, accountId: a.company?.id ?? null })));
    if (a.company) accountIds.add(a.company.id);
    return a;
  };
  if (held.meeting) {
    const m = held.meeting;
    dealId = m.dealId;
    const targets = hiddenFields(access, "meeting").includes("contactId") ? [] : (await ctx.runQuery(internal.activityTargets.targetsOf, { orgId, activityIds: [m.id] }))[m.id] ?? [];
    const people = [...new Set([m.contactId, ...targets.filter((t) => t.startsWith("con_"))].flatMap((x) => x ?? []))];
    const known = may(access, "contact", "read") ? await rowsById(client, orgId, "contact", people) : new Map<string, RegisterListRow>();
    for (const row of known.values()) { near.push(onRecord(row)); contactIds.add(row.id); if (row.accountId) accountIds.add(row.accountId); }
    const company = m.accountId ?? [...accountIds][0];
    if (company && may(access, "account", "read")) await from("account", company);
  } else if (args.about && args.about.object !== "meeting") {
    const a = await from(args.about.object, args.about.id);
    if (args.about.object === "contact" && a.people.some((p) => p.id === args.about!.id)) contactIds.add(args.about.id);
    if (args.about.object === "deal") dealId = args.about.id;
  }

  // Who the text names, on record as the caller sees them.
  const seesPeople = may(access, "contact", "read");
  const hidden = hiddenFields(access, "contact");
  const emails = [...call.speakers.flatMap((s) => (s.email ? [s.email] : [])), ...call.emails];
  const names = call.speakers.map((s) => s.name).slice(0, NAMES_MAX);
  const [addressed, named] = await Promise.all([
    seesPeople && !hidden.includes("email") ? recordsByAddress(client, orgId, emails, []) : { contacts: [] },
    seesPeople && !hidden.includes("fullName") && names.length ? client.listRegister(orgId, "contact", { filter: [{ field: "fullName", op: "in", value: names }], limit: NAMES_MAX }) : { rows: [] },
  ]);
  const people = placePeople({
    speakers: call.speakers, emails: call.emails, me: held.me, members: held.members, team: teamOf(held.members.map((m) => m.email), held.ourTeam),
    known: [...addressed.contacts, ...named.rows].map(onRecord), near,
  });
  return { ok: true as const, call, key: held.taken.includes(key) ? own : key, held: { ...held, meeting }, client, orgId, userId, people, from: { contactIds: [...contactIds], accountIds: [...accountIds], dealId } };
}

export type CallLook =
  | { ok: false; reason: string }
  | {
    ok: true; kind: PastedCall["kind"]; title: string | null; when: PastedWhen | null; characters: number; kept: number; most: number;
    people: Placed[];
    /** Whether where it was brought in from says who it was with. When it does not and nobody in `people` is on the other side, the person is asked. */
    known: boolean;
    /** The meeting it joins, when it was brought in from one. */
    meeting: { title: string | null; startAt: number | null } | null;
    /** The same text is here already. */
    already: { id: string; title: string } | null;
    /** Whether the caller has an AI plan to read it with. */
    plan: boolean;
  };

/** What Canon makes of the text before anything is saved. */
export const look = action({
  args: { ...source, /** Whom the person says it was with. */ people: v.optional(v.array(personArg)) },
  handler: async (ctx, args): Promise<CallLook> => {
    const caller = await requireCaller(ctx, { read: true });
    const p = await place(ctx, caller, args);
    if (!p.ok) return p;
    const { call, held, people, from } = p;
    return {
      ok: true, kind: call.kind, title: call.title, when: call.when, characters: call.characters, kept: call.kept, most: MAX_TRANSCRIPT_CHARS, people,
      known: from.contactIds.length + from.accountIds.length > 0 || from.dealId !== null,
      meeting: held.meeting && { title: held.meeting.title, startAt: held.meeting.startAt },
      already: held.call && !held.call.meetingGone ? { id: held.call.id, title: held.call.title } : null,
      plan: (await resolveLlm(ctx, p.userId)) !== null,
    };
  },
});

/** Whether what the person said of someone on the call is of this one. */
const isOf = (p: Placed, g: Given) => (g.name && p.name ? g.name.toLowerCase() === p.name.toLowerCase() : Boolean(g.email && g.email.toLowerCase() === p.email?.toLowerCase()));

export type CallBrought = { ok: false; reason: string } | { ok: true; callId: string; already: boolean; /** The meeting's save, for the lists that show it. */ save: { shard: number; seq: number } | null };

/** Save the call and log it as a meeting on who it was with; reading it goes on after this answers (callImports.status). */
export const bring = action({
  args: {
    ...source,
    title: v.optional(v.string()),
    /** When it was. Left out, the text's own date stands, else now. */
    startAt: v.optional(v.number()),
    /** Only its day is known: when that day begins where the person is. */
    dayStart: v.optional(v.number()),
    /** What the person says of who was on it: someone the text names, or someone it does not. */
    people: v.optional(v.array(personArg)),
    /** The company it was with (acc_…), when they say so. */
    accountId: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<CallBrought> => {
    const caller = await requireCaller(ctx);
    if (!may(caller.access, "meeting", "create")) throw new ConvexError("Your role cannot create meeting records");
    const p = await place(ctx, caller, args);
    if (!p.ok) return p;
    const { call, held, client, orgId, userId, from } = p;
    if (held.call && !held.call.meetingGone) return { ok: true, callId: held.call.id, already: true, save: null };

    // What the person says goes over what the text says. A record they name must be one they see.
    const given = args.people ?? [];
    const picked = await rowsById(client, orgId, "contact", given.flatMap((g) => (g.contactId ? [g.contactId] : [])));
    if (given.some((g) => g.contactId && !picked.has(g.contactId))) throw new ConvexError("One of these people is not in the workspace, or your role cannot see them");
    const asGiven = (g: Given, held: Placed | null): Placed => ({
      name: g.name?.trim() || held?.name || null, email: g.email?.trim().toLowerCase() || held?.email || null, ours: g.ours ?? held?.ours ?? false,
      contact: g.contactId ? onRecord(picked.get(g.contactId)!) : g.ours ? null : held?.contact ?? null, choices: [],
    });
    const people = [
      ...p.people.map((x) => { const g = given.find((y) => isOf(x, y)); return g ? asGiven(g, x) : x; }),
      ...given.filter((g) => !p.people.some((x) => isOf(x, g))).map((g) => asGiven(g, null)),
    ];
    const theirs = people.filter((x) => !x.ours);
    const byAddress = await recordsByAddress(client, orgId, [], domainsOf(theirs));
    const contactIds = [...new Set([...theirs.flatMap((x) => (x.contact ? [x.contact.id] : [])), ...from.contactIds])];
    const accounts = await rowsById(client, orgId, "account", [...(args.accountId ? [args.accountId] : []), ...from.accountIds, ...theirs.flatMap((x) => (x.contact?.accountId ? [x.contact.accountId] : []))]);
    if (args.accountId && !accounts.has(args.accountId)) throw new ConvexError("That company is not in the workspace, or your role cannot see it");
    const companies = [...new Map([...[...accounts.values()].map((r) => ({ id: r.id, ...(str(r.values.domain) ? { domain: str(r.values.domain)! } : {}) })), ...byAddress.companies].map((c) => [c.id, c])).values()];

    const now = Date.now();
    const when = call.when;
    const startAt = held.meeting?.startAt ?? args.startAt ?? when?.at ?? (when ? Date.parse(`${when.day}T12:00:00Z`) : now);
    if (!Number.isFinite(startAt) || startAt > now + DAY_MS) throw new ConvexError("A call that hasn't happened yet can't be brought in: check its date");
    const names = theirs.flatMap((x) => (x.contact?.name ?? x.name ? [x.contact?.name ?? x.name!] : []));
    const title = held.meeting?.title || args.title?.trim() || call.title || (names.length ? `Call with ${names.slice(0, 3).join(", ")}` : call.kind === "notes" ? "Call notes" : "Call");
    if (held.call && !await ctx.runMutation(internal.callImports.forgetMeeting, { orgId, userId, callId: held.call.id })) return { ok: true, callId: held.call.id, already: true, save: null };

    const side = new Map(people.flatMap((x) => (x.name ? [[x.name.toLowerCase(), x.ours ? "rep" as const : "customer" as const] as const] : [])));
    const lines = call.text.split("\n");
    const sideOf = (line: string) => { const who = line.slice(0, line.indexOf(":")).replace(/\s*\([^)]*\)\s*/g, " ").trim().toLowerCase(); return /^(me|you|i)$/.test(who) ? "rep" as const : side.get(who) ?? "unknown" as const; };
    const failed = async (message: string, callId?: Id<"callRecordings">) => {
      if (callId && !held.call) await ctx.runMutation(internal.callImports.discard, { orgId, userId, callId });
      throw new ConvexError(message);
    };
    const { callId, logged } = await importCall(ctx, {
      writer: userId,
      recording: {
        orgId, provider: "manual", externalCallId: p.key, ownerId: userId, title, callDate: new Date(startAt).toISOString(),
        ...(call.durationSeconds !== null ? { durationSeconds: call.durationSeconds } : {}),
        participants: [
          { name: held.me.name, email: held.me.email, role: "owner" },
          ...people.filter((x) => x.email?.toLowerCase() !== held.me.email.toLowerCase() && !(x.ours && x.name?.toLowerCase() === held.me.name.toLowerCase())).map((x) => {
            const email = x.email ?? x.contact?.email;
            return { name: x.contact?.name ?? x.name, ...(email ? { email } : {}), ...(x.contact ? { contactId: x.contact.id } : {}), role: x.ours ? "ours" : "attendee" };
          }),
        ],
        transcriptText: call.text,
        ...(call.kind === "transcript" ? { segments: lines.map((l, i) => ({ side: sideOf(l), startSeconds: call.times[i]?.startSeconds ?? null, endSeconds: call.times[i]?.endSeconds ?? null })) } : {}),
        sourceMetadata: {
          broughtIn: true, kind: call.kind, summary: call.summary, characters: call.characters, reading: { status: "reading", at: now },
          ...(args.fileName ? { fileName: args.fileName.slice(0, 200) } : {}),
        },
      },
      meeting: async () => ({
        title, startAt, ...(call.durationSeconds ? { endAt: startAt + call.durationSeconds * 1000 } : {}),
        notes: "", contactIds, companies, ...(held.meeting ? { meetingStreamId: held.meeting.id } : args.dayStart !== undefined ? { dayStart: args.dayStart } : {}),
        ...(from.dealId ? { dealStreamId: from.dealId } : {}),
      }),
    }).catch(async (cause: unknown) => {
      // Refused while it was being logged (a role that may not): the text does not stay behind.
      const left = await ctx.runQuery(internal.callImports.before, { orgId, userId, keys: [p.key], admitted: [] });
      return failed(cause instanceof ConvexError ? String(cause.data) : "The call could not be saved. Try again.", left.value?.call?.meetingGone ? left.value.call.id : undefined);
    });
    if (logged?.status === "skipped") await failed(`The call could not be logged: ${logged.reason ?? "try again"}`, callId);
    return { ok: true, callId, already: false, save: logged?.save ?? null };
  },
});

/** Read a call again: a plan was connected since, or the last read failed. */
export const readAgain = action({
  args: { callId: v.string() },
  handler: async (ctx, args): Promise<{ reading: boolean }> => {
    const caller = await requireCaller(ctx);
    return { reading: await ctx.runMutation(internal.callImports.readAgain, { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, callId: args.callId }) };
  },
});
