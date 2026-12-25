/**
 * Saving the fields a CSV import makes from the file's own columns (lib/objects/csvNewFields.ts). A field is saved in
 * the transaction of the first rows that fill it, never before: an import that is abandoned, or whose rows all fail,
 * leaves no empty field behind, and no record holds a value of a field that is not there.
 */
import { ConvexError, v, type Infer } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { logDataModelChange, memberInOrg } from "../lib";
import { scheduleNudge } from "../ledgerFeed";
import { can, refusal } from "./capabilities";
import { CUSTOM_FIELDS_MAX } from "./objects/fieldBuilder";
import { objectRow } from "./objects/orgDefs";
import { STANDARD_OBJECTS, type StandardObjectName } from "./objects/registry";
import { customField } from "./objects/validators";

export const newColumnArg = v.object({
  column: v.number(), label: v.string(),
  type: v.union(v.literal("text"), v.literal("number"), v.literal("currency"), v.literal("date"), v.literal("checkbox"), v.literal("picklist")),
});
export const plannedFieldArg = v.object({ field: customField, header: v.string() });
type Planned = Infer<typeof plannedFieldArg>;

const CHANGED = "The fields changed since this file was reviewed. Review it again.";

/**
 * Save the fields these rows fill, before they are written. Call what it returns with the rows that were saved: a field
 * only failed rows filled is taken out again.
 */
export async function openNewFields(
  ctx: MutationCtx, a: { orgId: Id<"organizations">; userId: Id<"users">; runId?: Id<"csvImportRuns">; object: StandardObjectName; rows: readonly { row: number; values: object }[] }, planned: readonly Planned[] = [],
): Promise<(saved: readonly number[]) => Promise<void>> {
  const filledBy = (p: Planned, rows: readonly { values: object }[]) => rows.some((r) => Object.hasOwn(r.values, p.field.apiName));
  const wanted = planned.filter((p) => filledBy(p, a.rows));
  if (!wanted.length) return async () => {};
  const before = await objectRow(ctx, a.orgId, a.object);
  const existing = before?.customFields ?? [];
  const missing = wanted.filter((p) => {
    const { field } = p;
    const held = existing.find((f) => f.fieldId === field.fieldId);
    if (!held) return true;
    // Another file's column can have taken this field's name since the review: its values are not this one's.
    if (!before?.csvHeaders?.some((h) => h.fieldId === p.field.fieldId && h.header === p.header)) throw new ConvexError(CHANGED);
    const options = "options" in held ? held.options.map((o) => o.value) : [];
    if (held.type !== field.type || held.archivedAt !== undefined || ("options" in field && field.options.some((o) => !options.includes(o.value)))) throw new ConvexError(CHANGED);
    return false;
  });
  if (!missing.length) return async () => {};
  const user = await memberInOrg(ctx, a.userId, a.orgId);
  if (!user || !can(user, "dataModel.edit")) throw new ConvexError(refusal("dataModel.edit"));
  const labels = new Set(existing.filter((f) => f.archivedAt === undefined).map((f) => f.label.toLowerCase()));
  if (existing.length + missing.length > CUSTOM_FIELDS_MAX || missing.some(({ field }) => labels.has(field.label.toLowerCase()))) throw new ConvexError(CHANGED);

  const docWith = (add: readonly Planned[]) => {
    return {
      registryVersion: (before?.registryVersion ?? 0) + 1,
      customFields: [...existing, ...add.map((p) => p.field)],
      csvHeaders: [...before?.csvHeaders ?? [], ...add.map((p) => ({ header: p.header, fieldId: p.field.fieldId }))],
      updatedAt: Date.now(),
    };
  };
  const id = before?._id ?? await ctx.db.insert("objectDefs", { orgId: a.orgId, apiName: a.object, ...docWith(missing) });
  if (before) await ctx.db.patch(id, docWith(missing));
  const made = (before?.registryVersion ?? 0) + 1;

  return async (saved) => {
    const rows = a.rows.filter((r) => saved.includes(r.row));
    const kept = missing.filter((p) => filledBy(p, rows));
    const doc = (await ctx.db.get(id))!;
    if (kept.length < missing.length) {
      // Saving the rows can have added a field or a stage of its own to the definition, so only these come out.
      const unfilled = new Set<string>(missing.filter((p) => !kept.includes(p)).map((p) => p.field.fieldId));
      const customFields = doc.customFields.filter((f) => !unfilled.has(f.fieldId));
      if (!before && !customFields.length && !doc.picklistOptions) await ctx.db.delete(id);
      else await ctx.db.patch(id, {
        customFields, csvHeaders: doc.csvHeaders?.filter((h) => !unfilled.has(h.fieldId)),
        ...(before && !kept.length && doc.registryVersion === made ? { registryVersion: before.registryVersion } : {}),
      });
    }
    if (!kept.length) return;
    for (const { field } of kept) {
      await logDataModelChange(ctx, user, {
        object: a.object, kind: "field_created", fieldId: field.fieldId, registryVersion: doc.registryVersion,
        summary: `Added field ${field.label} on ${before?.labels?.pluralLabel ?? STANDARD_OBJECTS[a.object].pluralLabel} from a CSV import`,
      });
    }
    const run = a.runId && await ctx.db.get(a.runId);
    if (run) await ctx.db.patch(run._id, { fieldsMade: [...run.fieldsMade ?? [], ...kept.map((p) => p.field.fieldId)] });
    await scheduleNudge(ctx, a.orgId);
  };
}
