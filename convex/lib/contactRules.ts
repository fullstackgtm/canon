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
import type { ChannelSuppressions, SuppressionIdentifiers } from "./suppressions/domain";

/**
 * `barred`: nobody here may use it. `person`: a person may and an agent may not, as with someone who unsubscribed or
 * replied. A list ranks by what the person may do, so an agent reads the order Home shows, and leaves out the number.
 */
export type ContactRule = "open" | "person" | "barred";

export async function contactRules(ctx: ActionCtx, orgId: Id<"organizations">, channel: "phone" | "email", values: ReadonlyArray<string | null>): Promise<ContactRule[]> {
  const rules: ContactRule[] = [];
  const agent = await agentClientOf(ctx) !== null;
  for (const batch of inBatches(values, IDS_PER_READ)) {
    // The number a link dials: an extension is not part of what the do-not-call list holds.
    const identifiers = batch.map((value) => (!value ? {} : channel === "phone" ? { phone: splitExtension(value).main } : { email: value }));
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
      identifiers: batch.map((p) => identifiersOf(onFile.get(p.id)?.values ?? p.values)),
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
