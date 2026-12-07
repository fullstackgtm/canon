/**
 * What a record page's Actions & rules rail lists (record-actions-rail.tsx), pure so its test reads the same rule:
 *
 * - Actions: the object's methods a person can run on this record now. The pinnable ones (recipes/methodActions.ts):
 *   core record writes and manual automation rules (`source: "rule"`) the caller's role is allowed, whose arguments a
 *   short form can ask for. Never one on an archived record.
 * - When…: the object's automatic rules (any trigger but manual), active or paused. `automations.list` answers null
 *   for anyone but an admin, so they see none and a note says admins manage them.
 */
import { pinnableMethods, type ActionMethod } from "../../../recipes/methodActions.ts";

/** A rule as `automations.list` returns it, with the fields the rail reads. */
export type RailRule = { id: string; name: string; object: string; status: string; trigger: { kind: string } };

export type RecordRail<M extends ActionMethod, R extends RailRule> = {
  actions: M[];
  /** Null when the caller isn't an admin: automatic rules are an admin's to see. */
  automatic: R[] | null;
};

export function recordRail<M extends ActionMethod, R extends RailRule>(
  object: string,
  methods: readonly M[] | null | undefined,
  rules: readonly R[] | null | undefined,
  ctx: { deleted?: boolean } = {},
): RecordRail<M, R> {
  return {
    actions: ctx.deleted ? [] : pinnableMethods(methods),
    automatic: rules === null || rules === undefined ? null
      : rules.filter((r) => r.object === object && r.trigger.kind !== "manual" && (r.status === "active" || r.status === "paused")),
  };
}

/** Whether the rail's button shows: a record with nothing to run and no automatic rule to show has no rail. */
export const railHasContent = (rail: RecordRail<ActionMethod, RailRule>) => rail.actions.length > 0 || (rail.automatic?.length ?? 0) > 0;

/** The small badge on an action's row: a manual automation, or a core method that runs now or in the background. */
export function methodBadge(method: Pick<ActionMethod, "source" | "latency">): string {
  if (method.source === "rule") return "manual rule";
  return method.latency === "job" ? "core · job" : "core · sync";
}

/** The prompt Ask Canon starts from for a new manual action, or a new automatic rule, on this object. */
export function newRulePrompt(kind: "action" | "automation", label: string): string {
  const noun = label.toLowerCase();
  const article = /^[aeiou]/.test(noun) ? "an" : "a";
  return kind === "action"
    ? `Propose a manual automation rule (trigger: manual) on ${noun} records that anyone who can edit ${article} ${noun} can run from its page: `
    : `Propose an automation rule: when ${article} ${noun} `;
}
