import { agentClientOf } from "../../lib";
import { ConvexError } from "convex/values";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { BUYER_EVENTS } from "../connectors/buyers.ts";
import { feedIsRead } from "../connectors/feeds";
import { tellBuyerEvents } from "../buyerEvents";
import type { RecipientUnsubscribeProof } from "../outbound/unsubscribe";
import { survivorOf } from "../../canon";
import { contactNames, currentContact } from "../../dealCommittee";
import { registerIdOf } from "../../objects";
import { ID } from "../canon/identity";
import { emailReceivedKey } from "../conversations/intake";
import { bareMessageId, messageIdForms } from "../email/messageIds";
import type { FreedStops } from "../email/silence";
import { channelOf, isPersonKind, normalizeSuppression, PERSON_KINDS, SUPPRESSION_CHANNELS, suppressionKeys, suppressionVerdict, type ChannelSuppressions, type SuppressionCause, type SuppressionChannel, type SuppressionIdentifiers, type SuppressionKind, type SuppressionPurpose, type SuppressionSource } from "./domain";

type ReadCtx = QueryCtx | MutationCtx;
/** Existing interactive sends are manual; service-JWT callers are agents, even when a person typed the CLI command. */
export async function callerOutreachPurpose(ctx: ReadCtx): Promise<SuppressionPurpose> {
  return await agentClientOf(ctx) ? "automated_outreach" : "manual_action";
}

/** Whether an email to exactly this address was not delivered and nobody has said since that it works. */
export const addressFailed = async (ctx: ReadCtx, orgId: Id<"organizations">, email: string): Promise<boolean> => {
  const value = normalizeSuppression("email", email);
  return value !== null && (await suppressionRow(ctx, orgId, "email", value, "bounce"))?.state === "active";
};

export const suppressionRow = (ctx: ReadCtx, orgId: Id<"organizations">, kind: SuppressionKind, value: string, source: SuppressionSource) =>
  ctx.db.query("suppressions").withIndex("by_orgId_and_kind_and_value_and_source", (q) => q.eq("orgId", orgId).eq("kind", kind).eq("value", value).eq("source", source)).unique();

/** Records merged into one person that are read for what was recorded on them. Past it nobody can say, so they are held back. */
const NAMES_MAX = 50;
/** Rules in force that name one record. */
const ROWS_MAX = 200;

/** Every record id this person goes by: their own, the one they were merged into, and all merged into that one. Null when that can't be told. */
export async function namesOf(ctx: ReadCtx, orgId: Id<"organizations">, contactId: string): Promise<string[] | null> {
  const current = await currentContact(ctx, orgId, contactId);
  if (!current) return null;
  const names = [...new Set([contactId, current, ...await contactNames(ctx, orgId, current)])];
  return names.length > NAMES_MAX ? null : names;
}

/** Whose address this is now, for a check that knows only the address. */
async function holderOf(ctx: ReadCtx, orgId: Id<"organizations">, email: string): Promise<string | null> {
  const named = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", ID.email).eq("externalId", email)).first();
  const entity = named && await ctx.db.get(await survivorOf(ctx, named.entityId));
  return entity?.entityType === "contact" ? registerIdOf(ctx, entity, "contact") : null;
}

/** The rules in force that name one of these records: on the person, or on an address, number or profile recorded as theirs. */
async function rowsNaming(ctx: ReadCtx, orgId: Id<"organizations">, names: Iterable<string>): Promise<Doc<"suppressions">[]> {
  const rows: Doc<"suppressions">[] = [];
  for (const name of new Set(names)) {
    const found = await ctx.db.query("suppressions").withIndex("by_orgId_and_contactId_and_state", (q) => q.eq("orgId", orgId).eq("contactId", name).eq("state", "active")).take(ROWS_MAX + 1);
    if (found.length > ROWS_MAX) throw new ConvexError("Suppression rules need repair before sending.");
    rows.push(...found);
  }
  return rows;
}

const personRecorded = async (ctx: ReadCtx, orgId: Id<"organizations">) => await ctx.db.query("suppressions")
  .withIndex("by_orgId_and_kind_and_value_and_source", (q) => q.eq("orgId", orgId).gte("kind", "person_email").lte("kind", "person_voice")).first() !== null;

/** What is recorded on these people themselves, whichever of their records it was written on. */
async function personCauses(ctx: ReadCtx, orgId: Id<"organizations">, contactIds: readonly string[]): Promise<SuppressionCause[]> {
  if (!contactIds.length || !await personRecorded(ctx, orgId)) return [];
  const names = new Set<string>();
  for (const contactId of contactIds) {
    if (names.has(contactId)) continue;
    const theirs = await namesOf(ctx, orgId, contactId);
    if (!theirs) return PERSON_KINDS.map((kind) => ({ kind, source: "manual", state: "active" }));
    for (const name of theirs) names.add(name);
  }
  return (await rowsNaming(ctx, orgId, names)).filter((r) => isPersonKind(r.kind));
}

/** What is recorded on an address, its domain, a number or a profile. Canonical DNC tombstones win throughout and after migration. */
async function identifierRows(ctx: ReadCtx, orgId: Id<"organizations">, identifiers: SuppressionIdentifiers) {
  const rows: Doc<"suppressions">[] = [], legacy: Doc<"dialerDoNotCall">[] = [];
  for (const { kind, value } of suppressionKeys(identifiers)) {
    const found = await ctx.db.query("suppressions").withIndex("by_orgId_and_kind_and_value_and_source", (q) => q.eq("orgId", orgId).eq("kind", kind).eq("value", value)).take(6);
    if (found.length > 5) throw new ConvexError("Suppression rules need repair before sending.");
    rows.push(...found);
    if (kind === "phone" && !found.some((r) => r.source === "dnc")) {
      // Keep this compatibility read for the rollout release. Retirement requires human-confirmed migration and a later release.
      const old = await ctx.db.query("dialerDoNotCall").withIndex("by_orgId_and_number", (q) => q.eq("orgId", orgId).eq("number", value)).first();
      if (old) legacy.push(old);
    }
  }
  return { rows, legacy };
}

/**
 * Bounded exact index reads. What is recorded on a person holds under any address, number or profile of theirs, now or
 * later: the person is the `contactId` given, whoever has the address now, and whoever an address or profile on the
 * list was recorded for, so a second record of theirs is held too. A number or a domain is shared, so it names nobody.
 */
export async function suppressionFor(ctx: ReadCtx, orgId: Id<"organizations">, identifiers: SuppressionIdentifiers, purpose: SuppressionPurpose): Promise<ChannelSuppressions> {
  const { rows, legacy } = await identifierRows(ctx, orgId, identifiers);
  const email = identifiers.email ? normalizeSuppression("email", identifiers.email) : null;
  const people = [identifiers.contactId, email && await holderOf(ctx, orgId, email),
    ...rows.map((r) => (r.state === "active" && (r.kind === "email" || r.kind === "linkedin") ? r.contactId : null))].filter((id) => typeof id === "string" && id !== "") as string[];
  return suppressionVerdict([...rows, ...legacy.map((): SuppressionCause => ({ kind: "phone", source: "dnc", state: "active" })), ...await personCauses(ctx, orgId, people)], purpose);
}

/** Messages a hold remembers, so one read again holds nobody a second time. */
const MESSAGES_KEPT = 20;

type SuppressionChange = {
  orgId: Id<"organizations">; kind: SuppressionKind; value: string; source: SuppressionSource;
  state: "active" | "lifted"; actor: Id<"users">; reason?: string; contactId?: string;
} | {
  orgId: Id<"organizations">; kind: "email"; value: string; source: "unsubscribe"; state: "active";
  actor: { kind: "recipient"; proof: RecipientUnsubscribeProof }; reason?: never; contactId?: never;
} | {
  /** Canon read a stop in this message of theirs. An address with no `contactId` is someone's who is not in Canon. */
  orgId: Id<"organizations">; kind: SuppressionKind; value: string; source: "reply"; state: "active";
  actor: { kind: "canon"; messageId: string }; reason?: never; contactId?: string;
} | {
  /** A mailbox's own bounce notice (convex/failedEmails.ts), which no person said. It names no contact: the address failed, not whoever has it. */
  orgId: Id<"organizations">; kind: "email"; value: string; source: "bounce"; state: "active";
  actor: { kind: "bounce"; /** When the mailbox was told. */ at: number }; reason: string; contactId?: never;
};

/** A person's own hold and the address it came with are one cause, and so are a recorded person and what was on file for them. */
const oneCause = (a: SuppressionSource, b: SuppressionSource) => a === "reply" ? b === "reply" : [a, b].every((s) => s === "manual" || s === "dnc");

async function liftRow(ctx: MutationCtx, row: Doc<"suppressions">, actor: Id<"users">, now: number, reason?: string) {
  await ctx.db.patch(row._id, { state: "lifted", updatedAt: now, liftedBy: actor, liftedAt: now });
  await ctx.db.insert("suppressionEvents", { orgId: row.orgId, suppressionId: row._id, actor, state: "lifted", at: now, ...(reason ? { reason: reason.slice(0, 200) } : {}) });
}

/**
 * What a person's rule covers goes with it: the addresses, numbers and profiles recorded for them on that channel. A
 * rule on one of those covers only itself, so lifting it never frees the person.
 */
async function liftWhole(ctx: MutationCtx, row: Doc<"suppressions">, actor: Id<"users">, now: number, reason?: string) {
  await liftRow(ctx, row, actor, now, reason);
  if (!isPersonKind(row.kind)) return;
  for (const other of await rowsNaming(ctx, row.orgId, await namesOf(ctx, row.orgId, row.value) ?? [row.value])) {
    if (other._id !== row._id && other.kind !== "domain" && channelOf(other.kind) === channelOf(row.kind) && oneCause(row.source, other.source)) await liftRow(ctx, other, actor, now, reason);
  }
}

export async function setSuppression(ctx: MutationCtx, a: SuppressionChange) {
  const actorId = typeof a.actor === "string" ? a.actor : undefined;
  const proof = typeof a.actor === "object" && a.actor?.kind === "recipient" ? a.actor.proof : undefined;
  const bounced = typeof a.actor === "object" && a.actor?.kind === "bounce" && a.kind === "email" && a.source === "bounce" && a.state === "active";
  const messageId = typeof a.actor === "object" && a.actor?.kind === "canon" ? bareMessageId(a.actor.messageId) : undefined;
  if (messageId !== undefined ? a.source !== "reply" || a.state !== "active" || (!a.contactId && a.kind !== "email") : !actorId && !bounced && (!proof || proof.kind !== "rfc8058" || !/^[a-f0-9]{64}$/.test(proof.tokenDigest)
    || !Number.isSafeInteger(proof.issuedAt) || !Number.isSafeInteger(proof.expiresAt)
    || a.kind !== "email" || a.source !== "unsubscribe" || a.state !== "active" || a.reason !== undefined || a.contactId !== undefined)) {
    throw new ConvexError("Invalid recipient suppression change.");
  }
  const value = normalizeSuppression(a.kind, a.value);
  if (!value) throw new ConvexError(`Enter a valid ${a.kind === "phone" ? "international phone number" : a.kind}.`);
  const existing = await suppressionRow(ctx, a.orgId, a.kind, value, a.source);
  const messages = messageId === undefined || existing?.messages?.includes(messageId) ? undefined : [...existing?.messages ?? [], messageId].slice(-MESSAGES_KEPT);
  if (existing?.state === a.state) {
    // Added by hand before: from now on it also says whose it is. A number may be shared, so it stays the workspace's.
    const link = a.state === "active" && a.contactId && !existing.contactId && a.kind !== "phone" ? { contactId: a.contactId } : {};
    if (messages || link.contactId) await ctx.db.patch(existing._id, { ...link, ...(messages ? { messages, updatedAt: Date.now() } : {}) });
    return existing._id;
  }
  const now = Date.now();
  if (existing && a.state === "lifted" && actorId) {
    await liftWhole(ctx, existing, actorId, now, a.reason);
    return existing._id;
  }
  // Retain the original DNC provenance even when an old client lifts before backfill reaches this number.
  const legacy = a.kind === "phone" && a.source === "dnc" && !existing
    ? await ctx.db.query("dialerDoNotCall").withIndex("by_orgId_and_number", (q) => q.eq("orgId", a.orgId).eq("number", value)).first() : null;
  const id = existing ? existing._id : await ctx.db.insert("suppressions", {
    orgId: a.orgId, kind: a.kind, value, source: a.source, state: a.state,
    ...(legacy?.addedBy || actorId ? { addedBy: legacy?.addedBy ?? actorId } : {}), addedAt: legacy?.addedAt ?? now,
    ...(proof ? { recipientProof: proof } : {}),
    ...(legacy?.contactId || a.contactId ? { contactId: legacy?.contactId ?? a.contactId } : {}),
    ...(legacy?.reason || a.reason ? { reason: (legacy?.reason ?? a.reason)!.slice(0, 200) } : {}),
    ...(legacy ? { legacyId: legacy._id } : {}), ...(messages ? { messages } : {}), updatedAt: now,
    ...(a.state === "lifted" ? { liftedBy: actorId, liftedAt: now } : {}),
  });
  // Recorded again: by whoever says so now, on whom they say it.
  if (existing) await ctx.db.patch(id, { state: a.state, updatedAt: now, ...(proof || bounced ? {} : { addedBy: actorId, addedAt: now }), ...(proof ? { recipientProof: proof } : {}), ...(messages ? { messages } : {}),
    ...(a.contactId ? { contactId: a.contactId } : {}), ...(a.reason ? { reason: a.reason.slice(0, 200) } : {}), liftedBy: undefined, liftedAt: undefined });
  await ctx.db.insert("suppressionEvents", { orgId: a.orgId, suppressionId: id, ...(actorId ? { actor: actorId } : proof ? { recipientProof: proof } : {}),
    state: a.state, at: now, ...(a.reason ? { reason: a.reason.slice(0, 200) } : {}) });
  if (a.kind === "email" && a.state === "active" && await feedIsRead(ctx, a.orgId, BUYER_EVENTS)) {
    await ctx.scheduler.runAfter(0, internal.buyerEvents.addressBarred, { orgId: a.orgId, address: value, kind: a.source === "bounce" ? "bounce" : "unsubscribe", ref: `suppressed:${id}:${now}`, at: typeof a.actor === "object" && a.actor.kind === "bounce" ? a.actor.at : now });
  }
  return id;
}

/**
 * "Do not contact this person", on these channels: on the person under every record of theirs, so undoing a merge frees
 * nobody, on what Canon has on file for them, and on the address an unconfirmed stop came from, which they may have
 * changed since. A stop on any other channel still waits for an answer.
 */
export async function recordPerson(ctx: MutationCtx, a: { orgId: Id<"organizations">; actor: Id<"users">; contactId: string; onFile: SuppressionIdentifiers; others?: { emails: string[]; phones: string[] }; channels: readonly SuppressionChannel[] }) {
  const base = { orgId: a.orgId, actor: a.actor, state: "active" as const, contactId: a.contactId };
  const names = await namesOf(ctx, a.orgId, a.contactId) ?? [a.contactId];
  for (const channel of a.channels) {
    for (const name of names) await setSuppression(ctx, { ...base, kind: `person_${channel}`, value: name, contactId: name, source: "manual" });
    const [kind, onFile, source] = channel === "email" ? ["email", [a.onFile.email, ...a.others?.emails ?? []], "manual"] as const
      : channel === "voice" ? ["phone", [a.onFile.phone, ...a.others?.phones ?? []], "dnc"] as const : ["linkedin", [a.onFile.linkedinUrl], "manual"] as const;
    // What is on file may not be an address or a number at all: the person is held all the same.
    for (const value of new Set(onFile.map((raw) => (raw ? normalizeSuppression(kind, raw) : null)))) if (value) await setSuppression(ctx, { ...base, kind, value, source });
  }
  for (const row of await heldRows(ctx, a)) if (!isPersonKind(row.kind)) await setSuppression(ctx, { ...base, kind: row.kind, value: row.value, source: "manual", contactId: row.contactId ?? a.contactId });
  await liftHold(ctx, a);
  // Follow-ups a module runs stop too, also for someone with no address on file, whom `addressBarred` would not find.
  const at = Date.now(), ref = `recorded:${at}`;
  await tellBuyerEvents(ctx, a.orgId, a.contactId, a.channels.includes("email") ? [{ kind: "unsubscribe", ref, at }]
    : a.channels.flatMap((channel) => (channel === "email" ? [] : [{ kind: "unsubscribe" as const, ref: `${ref}:${channel}`, at, channel }])));
}

/** Canon read a stop in this person's reply: hold them back on every channel until someone here says whether they meant it. A message read before holds nobody again. */
export async function holdPerson(ctx: MutationCtx, a: { orgId: Id<"organizations">; contactId: string; from: string; messageId: string }): Promise<void> {
  const names = await namesOf(ctx, a.orgId, a.contactId) ?? [a.contactId];
  for (const name of names) if ((await suppressionRow(ctx, a.orgId, "person_email", name, "reply"))?.messages?.includes(bareMessageId(a.messageId))) return;
  // Recorded by someone already: there is nothing left to confirm.
  const recorded = new Set((await rowsNaming(ctx, a.orgId, names)).flatMap((r) => (r.source === "manual" ? [r.kind] : [])));
  if (PERSON_KINDS.every((kind) => recorded.has(kind))) return;
  const actor = { kind: "canon" as const, messageId: a.messageId };
  for (const name of names) for (const kind of PERSON_KINDS) await setSuppression(ctx, { orgId: a.orgId, kind, value: name, source: "reply", state: "active", actor, contactId: name });
  if (normalizeSuppression("email", a.from)) await setSuppression(ctx, { orgId: a.orgId, kind: "email", value: a.from, source: "reply", state: "active", actor, contactId: a.contactId });
}

/** Canon read a stop from someone who is not in Canon: their address is held, and they are too once someone adds them (colleagues.ts). It says nothing of the person whose email they answered. */
export async function holdAddress(ctx: MutationCtx, a: { orgId: Id<"organizations">; address: string; messageId: string }): Promise<void> {
  const value = normalizeSuppression("email", a.address);
  if (!value || (await suppressionRow(ctx, a.orgId, "email", value, "reply"))?.messages?.includes(bareMessageId(a.messageId))) return;
  await setSuppression(ctx, { orgId: a.orgId, kind: "email", value, source: "reply", state: "active", actor: { kind: "canon", messageId: a.messageId } });
}

/** Whether they asked to be left alone and Canon heard of it after `at`: an older email of theirs that comes in late asks for nothing. */
export const stoppedSince = async (ctx: ReadCtx, orgId: Id<"organizations">, address: string, at: number): Promise<boolean> => {
  const value = normalizeSuppression("email", address), row = value ? await suppressionRow(ctx, orgId, "email", value, "reply") : null;
  return row?.state === "active" && row.updatedAt >= at;
};

/** The unconfirmed stops on this person, on these channels, and on the address `onFile` where it was held before they were in Canon (holdAddress). */
export const heldRows = async (ctx: ReadCtx, a: { orgId: Id<"organizations">; contactId: string; onFile: SuppressionIdentifiers; channels: readonly SuppressionChannel[] }) =>
  [...await rowsNaming(ctx, a.orgId, await namesOf(ctx, a.orgId, a.contactId) ?? [a.contactId]), ...(await identifierRows(ctx, a.orgId, a.onFile)).rows.filter((r) => r.state === "active" && !r.contactId)]
    .filter((r) => r.source === "reply" && r.kind !== "domain" && a.channels.includes(channelOf(r.kind)));

/** End an unconfirmed stop on these channels. What somebody recorded, an unsubscribe and a failed address stay. */
export async function liftHold(ctx: MutationCtx, a: { orgId: Id<"organizations">; actor: Id<"users">; contactId: string; onFile: SuppressionIdentifiers; channels: readonly SuppressionChannel[] }): Promise<number> {
  const held = await heldRows(ctx, a);
  const now = Date.now();
  for (const row of held) await liftRow(ctx, row, a.actor, now);
  return held.length;
}

/** Which of this person's stops no longer count: the messages someone here said were misread, and any before `at`, when an admin last let them be contacted again. */
export async function freedStops(ctx: ReadCtx, orgId: Id<"organizations">, contactId: string): Promise<FreedStops> {
  if (!await personRecorded(ctx, orgId)) return { at: 0, keys: new Set() };
  const rows = await Promise.all((await namesOf(ctx, orgId, contactId) ?? []).flatMap((name) => (["reply", "manual"] as const).map((source) => suppressionRow(ctx, orgId, "person_email", name, source))));
  const lifted = rows.filter((r) => r?.state === "lifted");
  return {
    at: Math.max(0, ...lifted.map((r) => (r!.source === "manual" ? r!.liftedAt ?? 0 : 0))),
    keys: new Set(lifted.flatMap((r) => (r!.source === "reply" ? (r!.messages ?? []).flatMap((id) => messageIdForms(id).map(emailReceivedKey)) : []))),
  };
}

/** Every rule in force on this person: on themselves, and on what Canon has on file for them. */
export async function rulesOn(ctx: ReadCtx, orgId: Id<"organizations">, contactId: string, onFile: SuppressionIdentifiers) {
  const names = await namesOf(ctx, orgId, contactId) ?? [contactId];
  const { rows, legacy } = await identifierRows(ctx, orgId, onFile);
  return { names, legacy, rows: [...(await rowsNaming(ctx, orgId, names)).filter((r) => isPersonKind(r.kind)), ...rows.filter((r) => r.state === "active")] };
}

/**
 * An admin lets this person be contacted again: what was recorded on them or held for them, and on their details unless
 * it was recorded for someone else they share one with. An unsubscribe, a failed address and a whole domain stay, and
 * so does a number nobody's name is on: others may share it, so it is lifted in Settings.
 */
export async function liftPerson(ctx: MutationCtx, a: { orgId: Id<"organizations">; actor: Id<"users">; contactId: string; onFile: SuppressionIdentifiers }): Promise<number> {
  const { names, rows, legacy } = await rulesOn(ctx, a.orgId, a.contactId, a.onFile);
  const now = Date.now();
  let lifted = await liftHold(ctx, { ...a, channels: SUPPRESSION_CHANNELS });
  const theirs = [...await rowsNaming(ctx, a.orgId, names), ...rows.filter((r) => !r.contactId && r.kind !== "phone")];
  for (const row of new Map(theirs.map((r) => [r._id, r])).values()) {
    if (row.kind === "domain" || (row.source !== "manual" && row.source !== "dnc")) continue;
    await liftRow(ctx, row, a.actor, now);
    lifted++;
  }
  for (const old of legacy) if (old.contactId && names.includes(old.contactId)) {
    await setSuppression(ctx, { orgId: a.orgId, kind: "phone", value: old.number, source: "dnc", state: "lifted", actor: a.actor });
    lifted++;
  }
  return lifted;
}

/** Check-then-insert in the migration transaction; never overwrite a newer rule or a lift. */
export async function migrateDncRow(ctx: MutationCtx, legacy: Doc<"dialerDoNotCall">) {
  const value = normalizeSuppression("phone", legacy.number);
  if (!value) throw new ConvexError("Legacy DNC number needs repair before migration can finish.");
  if (await suppressionRow(ctx, legacy.orgId, "phone", value, "dnc")) return;
  await ctx.db.insert("suppressions", {
    orgId: legacy.orgId, kind: "phone", value, source: "dnc", state: "active", addedBy: legacy.addedBy, addedAt: legacy.addedAt,
    ...(legacy.contactId ? { contactId: legacy.contactId } : {}), ...(legacy.reason ? { reason: legacy.reason } : {}), legacyId: legacy._id, updatedAt: Date.now(),
  });
}
