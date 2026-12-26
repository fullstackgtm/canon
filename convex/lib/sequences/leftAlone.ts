/**
 * Whom a running sequence makes no task for. A job can't read the do-not-contact list (docs/modules.md, "Workspace
 * suppression"), so Canon asks it here, in the transaction that would write the task: a stop recorded at any moment
 * before the task is made counts, however the person came into the sequence.
 */
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx, MutationCtx } from "../../_generated/server";
import type { ModuleManifest } from "../../../modules/kernel/manifest.ts";
import { namesReview } from "../../../modules/kernel/reviews.ts";
import { notToBeContacted, stepChannels, type StepKind } from "../../../modules/kernel/sequences.ts";
import { clientFor } from "../../records";
import { identifiersOf } from "../contactRules";
import type { AppliedIntent, ModuleScope } from "../modules/scope";
import type { SuppressionIdentifiers } from "../suppressions/domain";
import { suppressionFor } from "../suppressions/store";

export type OnFile = SuppressionIdentifiers & { contactId: string };

/** The task this write makes, as `sequence.variables.v1` modules keep them, or null. */
function taskOf(manifest: ModuleManifest, it: AppliedIntent) {
  if (it.op !== "put" || it.collection !== "tasks" || !namesReview(manifest, "sequence.variables.v1")) return null;
  const { contact, sequence } = it.data;
  return typeof contact === "string" && typeof sequence === "string" ? { contact, sequence, kind: it.data.kind as StepKind, data: it.data } : null;
}

/**
 * What Canon has on file now for the people these writes make tasks for: a number or an address may be on the list by
 * itself. For someone merged since, that is the record they became, which their task opens.
 */
export async function onFileFor(ctx: ActionCtx, orgId: Id<"organizations">, manifest: ModuleManifest, intents: readonly AppliedIntent[]): Promise<OnFile[]> {
  const contactIds = [...new Set(intents.flatMap((it) => taskOf(manifest, it)?.contact ?? []))];
  if (!contactIds.length) return [];
  const became: Map<string, string> = new Map(await ctx.runQuery(internal.dealCommittee.survivors, { orgId, object: "contact", ids: contactIds }));
  return Promise.all(contactIds.map(async (contactId) => ({ ...identifiersOf(((await clientFor(ctx).getContact(orgId, became.get(contactId) ?? contactId)) ?? {}) as Record<string, unknown>), contactId })));
}

/**
 * A job's writes without the tasks for people not to be contacted in a way their sequence's steps use, the rule adding
 * someone by name and the launch review follow. Their follow-ups end instead, as when they ask while these run.
 */
export async function withoutLeftAlone(ctx: MutationCtx, scope: ModuleScope, intents: readonly AppliedIntent[], onFile: readonly OnFile[]): Promise<AppliedIntent[]> {
  const out: AppliedIntent[] = [];
  for (const it of intents) {
    const task = taskOf(scope.manifest, it);
    if (!task) { out.push(it); continue; }
    const steps = await scope.view("steps.forSequence", { sequence: task.sequence });
    // The task's own kind too: its step may have been edited since the job read it.
    const channels = stepChannels([task.kind, ...(Array.isArray(steps) ? steps : []).map((s) => s.data.kind as StepKind)]);
    const now = onFile.find((p) => p.contactId === task.contact);
    if (!notToBeContacted(await suppressionFor(ctx, scope.orgId, { ...identifiersOf(task.data), ...now, contactId: task.contact }, "automated_outreach"), channels)) out.push(it);
    // A version from before follow-ups heard buyers can't end them: it just gets no task.
    else if (scope.manifest.machines?.enrollment?.transitions.answered?.system) out.push({ op: "transition", machine: "enrollment", name: "answered", key: `${task.sequence}|${task.contact}`, args: { why: "unsubscribed" } });
  }
  return out;
}
