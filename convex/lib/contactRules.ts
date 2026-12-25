/** Whether the caller may use a number or an address, for the lists Home and an agent share. */
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { IDS_PER_READ, inBatches } from "../contactHistory";
import { agentClientOf } from "../lib";
import { splitExtension } from "./dialer/telnyx";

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
    const blocked = (found: typeof byPerson, j: number) => found?.[j]?.[channel === "phone" ? "voice" : "email"].blocked === true;
    rules.push(...identifiers.map((_, j): ContactRule => (blocked(byPerson, j) ? "barred" : blocked(byAgent, j) ? "person" : "open")));
  }
  return rules;
}
