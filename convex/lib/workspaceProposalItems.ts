/**
 * A change set's items (convex/workspaceProposals.ts, docs/object-contract.md D5): each wraps one existing reviewable
 * change by its id, and the change set only records what review decided. A personal page version (pageLayers) is
 * applied by promotion, a proposed automation version (automationVersions) by the automations approval, and a held
 * MCP call (pendingActions, mcpApprovals) by its owner's own decision.
 *
 * Pure: validators and types only, so the schema can import it.
 */
import { v, type Infer } from "convex/values";

/** The most items one change set carries. */
export const MAX_PROPOSAL_ITEMS = 20;

export const proposalItemStatus = v.union(v.literal("pending"), v.literal("applied"), v.literal("skipped"), v.literal("failed"));
const itemRisk = v.union(v.literal("write"), v.literal("dangerous"));
export const proposalPromoteTarget = v.union(v.object({ kind: v.literal("everyone") }), v.object({ kind: v.literal("role"), roleKey: v.string() }), v.object({ kind: v.literal("team"), teamId: v.id("teamGroups") }));

/** What every item has: whether the decider applies it, what became of it, and why. */
const common = {
  id: v.string(), summary: v.string(), selected: v.boolean(), status: proposalItemStatus,
  detail: v.optional(v.string()), risk: v.optional(itemRisk), cost: v.optional(v.string()),
};

export const proposalItem = v.union(
  v.object({ ...common, kind: v.literal("page_layer"), layerId: v.id("pageLayers"), target: v.string(), promoteTarget: v.optional(proposalPromoteTarget) }),
  v.object({ ...common, kind: v.literal("automation_version"), versionId: v.union(v.id("automationVersions"), v.id("configEntries")) }),
  v.object({ ...common, kind: v.literal("mcp_approval"), approvalId: v.id("pendingActions"), tool: v.string(), action: v.optional(v.string()) }),
);

export const proposalStatus = v.union(
  v.literal("draft"), v.literal("submitted"), v.literal("approved"), v.literal("partially_applied"), v.literal("rejected"), v.literal("discarded"),
);

export const proposalSourceContext = v.object({ object: v.optional(v.string()), recordId: v.optional(v.string()), pageTarget: v.optional(v.string()) });

export type ProposalItem = Infer<typeof proposalItem>;
export type ProposalStatus = Infer<typeof proposalStatus>;
export type ProposalItemStatus = Infer<typeof proposalItemStatus>;

/**
 * Where a change set stands once its approval ran: every selected item applied, some applied and some failed, or none
 * applied (it stays submitted, for another try or a rejection). Unselected items are skipped only once something
 * applied, so a change set nothing came of can still be approved with them.
 */
export function settledStatus(items: readonly Pick<ProposalItem, "selected" | "status">[]): "approved" | "partially_applied" | "submitted" {
  const chosen = items.filter((i) => i.selected);
  const applied = chosen.filter((i) => i.status === "applied").length;
  if (!applied) return "submitted";
  return applied === chosen.length ? "approved" : "partially_applied";
}
