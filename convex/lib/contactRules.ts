/** Whether the caller may use a number, an address or a LinkedIn profile, for the lists Home and an agent share. */
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { IDS_PER_READ, inBatches } from "../contactHistory";
import { rowsById } from "../associations";
import { agentClientOf } from "../lib";
import { clientFor } from "../records";
import { splitExtension } from "./dialer/telnyx";
import { publicIdentifierOf } from "./linkedin/cadence";
import { SUPPRESSION_CHANNELS, type ChannelSuppressions, type SuppressionChannel, type SuppressionIdentifiers } from "./suppressions/domain";

/**
 * `barred`: nobody here may use it. `person`: a person may and an agent may not, as with someone who unsubscribed or
 * replied. A list ranks by what the person may do, so an agent reads the order Home shows, and leaves out the number.
 */
export type ContactRule = "open" | "person" | "barred";

export async function contactRules(ctx: ActionCtx, orgId: Id<"organizations">, channel: "phone" | "email", values: ReadonlyArray<string | null>, /** Whose each value is, by the same index, where that is known. */ of: ReadonlyArray<string | null> = []): Promise<ContactRule[]> {
  const rules: ContactRule[] = [];
  const agent = await agentClientOf(ctx) !== null;
  for (const batch of inBatches(values, IDS_PER_READ)) {
    // The number a link dials: an extension is not part of what the do-not-call list holds.
    const identifiers = batch.map((value, j) => {
      const contactId = of[rules.length + j];
      // Someone with none on file is judged all the same: they may be offered through their company's.
      return { ...(contactId ? { contactId } : {}), ...(!value ? {} : channel === "phone" ? { phone: splitExtension(value).main } : { email: value }) };
    });
    const [byPerson, byAgent] = await Promise.all((["manual_action", "automated_outreach"] as const).map((purpose) =>
      purpose === "manual_action" || agent ? ctx.runQuery(internal.suppressions.checkIdentifiers, { orgId, purpose, identifiers }) : null));
    const blocked = (found: typeof byPerson, j: number) => found?.[j]?.[channel === "phone" ? "voice" : channel].blocked === true;
    rules.push(...identifiers.map((_, j): ContactRule => (blocked(byPerson, j) ? "barred" : blocked(byAgent, j) ? "person" : "open")));
  }
  return rules;
}

/** How someone can be written to from their page: an email first, else by the caller's own hand on LinkedIn. */
export type WriteBy = "email" | "linkedin";
const text = (x: unknown) => (typeof x === "string" ? x.trim() : "");

/** Everything on file to check a person under, also what the caller's role hides: it only decides, and is never returned. */
export function identifiersOf({ email, phone, linkedinUrl }: Readonly<Record<string, unknown>> = {}): SuppressionIdentifiers {
  return { ...(text(email) ? { email: text(email) } : {}), ...(text(phone) ? { phone: splitExtension(text(phone)).main } : {}), ...(text(linkedinUrl) ? { linkedinUrl: text(linkedinUrl) } : {}) };
}

/** On a do-not-contact list under anything of theirs, so not to be reached another way round it. A failed address is no such wish. */
export const leftAlone = (rules: Partial<ChannelSuppressions>) => Object.values(rules).some((channel) => channel.reasons.some((r) => r.code !== "suppression.bounce"));

/** The channels on which each of these people is not to be contacted by anyone here, whatever address or number they have; those free on all are left out. */
export async function barredChannels(ctx: ActionCtx, orgId: Id<"organizations">, people: ReadonlyArray<{ id: string; values?: Readonly<Record<string, unknown>> }>): Promise<Map<string, SuppressionChannel[]>> {
  const out = new Map<string, SuppressionChannel[]>();
  for (const batch of inBatches([...new Map(people.map((p) => [p.id, p])).values()], IDS_PER_READ)) {
    const held = await ctx.runQuery(internal.suppressions.checkIdentifiers, { orgId, purpose: "manual_action", identifiers: batch.map((p) => ({ contactId: p.id, ...identifiersOf(p.values) })) });
    batch.forEach(({ id }, i) => {
      const barred = SUPPRESSION_CHANNELS.filter((channel) => held[i]![channel].blocked);
      if (barred.length) out.set(id, barred);
    });
  }
  return out;
}

/** Those of these people who are to be left alone on every channel, so a list that says who to turn to leaves them out. */
export async function toLeaveAlone(ctx: ActionCtx, orgId: Id<"organizations">, contactIds: Iterable<string>): Promise<Set<string>> {
  const barred = await barredChannels(ctx, orgId, [...contactIds].map((id) => ({ id })));
  return new Set([...barred].flatMap(([id, channels]) => (channels.length === SUPPRESSION_CHANNELS.length ? [id] : [])));
}

/** What stands in the way of calling these people and these companies: a person's number is judged with the person, a company's as the bare number it is. */
export type CallRules = { person: ReadonlyMap<string, ContactRule>; office: ReadonlyMap<string, ContactRule>; /** Who is to be left alone on every channel. */ alone: ReadonlySet<string> };
export async function callRules(ctx: ActionCtx, orgId: Id<"organizations">, people: readonly string[], phoneOf: (id: string) => string | null, offices: ReadonlyArray<string | null>): Promise<CallRules> {
  const ids = [...new Set(people)], numbers = [...new Set(offices.flatMap((n) => n ?? []))];
  const [rules, alone] = await Promise.all([contactRules(ctx, orgId, "phone", [...ids.map(phoneOf), ...numbers], ids), toLeaveAlone(ctx, orgId, ids)]);
  return { person: new Map(ids.map((id, i) => [id, rules[i]!])), office: new Map(numbers.map((n, i) => [n, rules[ids.length + i]!])), alone };
}

/**
 * How a list may offer to write to each of these people, null when it may not: someone to be
 * left alone is offered no way. `unasked`: outreach nobody
 * asked for, where an unsubscribe and any list count.
 */
export async function waysToWrite(ctx: ActionCtx, orgId: Id<"organizations">, people: ReadonlyArray<{ id: string; values: Readonly<Record<string, unknown>> }>, unasked: boolean): Promise<Array<WriteBy | null>> {
  const automated = unasked || await agentClientOf(ctx) !== null;
  const out: Array<WriteBy | null> = [];
  for (const batch of inBatches(people, IDS_PER_READ)) {
    const onFile = await rowsById(clientFor(ctx), orgId, "contact", batch.map((p) => p.id));
    const held = await ctx.runQuery(internal.suppressions.checkIdentifiers, {
      orgId, purpose: automated ? "automated_outreach" : "manual_action",
      identifiers: batch.map((p) => ({ contactId: p.id, ...identifiersOf(onFile.get(p.id)?.values ?? p.values) })),
    });
    out.push(...batch.map(({ values }, i): WriteBy | null => {
      const rules = held[i]!;
      // Someone who only asked not to be called may still be emailed, but LinkedIn is no way round it (suppressions.mayContact).
      const { voice: _calls, ...written } = rules;
      if (leftAlone(unasked ? rules : written)) return null;
      return text(values.email) && !rules.email.blocked ? "email" : publicIdentifierOf(text(values.linkedinUrl)) && !leftAlone(rules) ? "linkedin" : null;
    }));
  }
  return out;
}
