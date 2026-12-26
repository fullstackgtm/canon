import type { FunctionArgs, FunctionReturnType } from "convex/server";
import type { ViewerClient, ViewerOutcome, ViewerSession } from "@/lib/viewer-session";
import { api } from "../../../convex/_generated/api.js";
import type { Id } from "../../../convex/_generated/dataModel";
import { decodeCsv, parseCsv } from "../../../convex/lib/objects/csvImport.ts";
import { customCsvLookups, planCustomCsv, resolveCustomCsv, type CsvMember, type CsvTargets } from "../../../convex/lib/objects/customCsv.ts";
import { IN_VALUES_MAX, LIST_LIMIT_MAX } from "../../../convex/lib/objects/listSpec.ts";
import type { FieldDef } from "../../../convex/lib/objects/registry";
import type { CsvFormatChoice } from "./csv-formats";

type Preview = FunctionReturnType<typeof api.csvImports.preview>;
type PreviewArgs = FunctionArgs<typeof api.csvImports.preview>;
type NewFields = NonNullable<PreviewArgs["newFields"]>;
type SelectedFile = { newFields: NewFields; file: { name: string; storageId: Id<"_storage"> }; preview: Preview; samples: string[][] };
const SAMPLE_ROWS = 5;

export function chooseCsvFile(
  session: ViewerSession,
  picked: File,
  options: Omit<PreviewArgs, "storageId" | "mapping" | "stageMap">,
  publish: (selection: SelectedFile) => undefined,
  onError: (cause: unknown) => undefined,
  /** The columns to keep as new fields, once it is known which of the file's columns Canon has none for. */
  keep?: (first: Preview) => NewFields,
) {
  return session.run(async (client) => {
    const url = await client.mutation(api.csvImports.generateUploadUrl, {});
    const response = await client.step((signal) => fetch(url, {
      method: "POST", headers: { "Content-Type": picked.type || "text/csv" }, body: picked, signal,
    }));
    if (!response.ok) throw new Error(`The upload failed (${response.status}). Try again.`);
    const { storageId } = await client.step(() => response.json() as Promise<{ storageId: Id<"_storage"> }>);
    const bytes = await client.step(() => picked.arrayBuffer());
    const digest = await client.step(() => crypto.subtle.digest("SHA-256", bytes));
    await client.mutation(api.csvImports.claimUpload, { storageId, sha256: btoa(String.fromCharCode(...new Uint8Array(digest))) });
    const { preview, newFields } = await (async () => {
      const first = await client.action(api.csvImports.preview, { ...options, storageId });
      const newFields = keep?.(first) ?? [];
      return { newFields, preview: newFields.length ? await client.action(api.csvImports.preview, { ...options, storageId, mapping: [...first.mapping], newFields }) : first };
    })().catch(async (cause: unknown) => {
      // Nobody is given this file to import or take back, so it doesn't stay.
      await client.mutation(api.csvImports.discardUpload, { storageId }).catch(() => undefined);
      throw cause;
    });
    const sample = decodeCsv(bytes).slice(0, 65536);
    return { file: { name: picked.name, storageId }, newFields, preview, samples: parseCsv(sample).slice(1).filter((row) => row.some((cell) => cell.trim())).slice(0, SAMPLE_ROWS) };
  }, publish, onError);
}

/** The stage mapping takes effect when the save succeeds, even if the new preview fails. */
export async function applyCsvStages(
  session: ViewerSession,
  pipeline: FunctionArgs<typeof api.pipelines.save> | null,
  preview: PreviewArgs,
  delivery: {
    saved: () => undefined;
    refreshed: (result: Preview) => undefined;
    saveFailed: (cause: unknown) => undefined;
    refreshFailed: (cause: unknown) => undefined;
  },
): Promise<ViewerOutcome> {
  let refresh: Promise<ViewerOutcome> | undefined;
  const saved = await session.run(async (client) => {
    if (pipeline) await client.mutation(api.pipelines.save, pipeline);
  }, () => {
    delivery.saved();
    refresh = session.run((client) => client.action(api.csvImports.preview, preview), delivery.refreshed, delivery.refreshFailed);
  }, delivery.saveFailed);
  return refresh ?? saved;
}

const LOOKUP_BATCH = Math.min(IN_VALUES_MAX, LIST_LIMIT_MAX);
/** The limit on objects.createManyScoped (CREATE_MANY_MAX). */
const CREATE_BATCH = 25;

async function readTargets(client: ViewerClient, object: string, want: { ids: Set<string>; titles: Set<string> }): Promise<CsvTargets> {
  const ids = new Set<string>();
  const titles = new Map<string, string[]>();
  for (const [field, values] of [["id", [...want.ids]], ["recordTitle", [...want.titles]]] as const) {
    for (let i = 0; i < values.length; i += LOOKUP_BATCH) {
      const filter = [{ field, op: "in" as const, value: values.slice(i, i + LOOKUP_BATCH) }];
      let cursor: string | undefined;
      do {
        const page = await client.action(api.objects.list, { object, filter, limit: LIST_LIMIT_MAX, ...(cursor ? { cursor } : {}) });
        for (const row of page.rows) {
          ids.add(row.id);
          if (field === "recordTitle") titles.set(row.title, [...new Set([...(titles.get(row.title) ?? []), row.id])]);
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
    }
  }
  return { ids, titles };
}

type CustomCsv = { file: File; object: string; label: string; fields: readonly FieldDef[]; members: readonly CsvMember[] | undefined; american?: boolean; formats?: readonly CsvFormatChoice[] };
type Imported = { created: number; total: number; problems: string[]; ignored: string[] };

/** A custom object's file with its columns matched: the dialog shows it, and the import writes it. */
export const readCustomCsv = async (client: ViewerClient, { file, fields, american, formats }: Pick<CustomCsv, "file" | "fields" | "american" | "formats">) => planCustomCsv(fields, decodeCsv(await client.step(() => file.arrayBuffer())), american, formats);

export function importCustomCsv(
  session: ViewerSession,
  input: CustomCsv,
  publish: (result: Imported) => undefined,
  onError: (cause: unknown) => undefined,
) {
  return session.run(async (client) => {
    const plan = await readCustomCsv(client, input);
    if (!plan.mapped.length) throw new Error(`No column matches a ${input.label.toLowerCase()} field. Name the columns as the fields are named.`);
    if (!input.members) throw new Error("The workspace's members are still loading; try again in a moment");
    const targets = new Map<string, CsvTargets>();
    for (const [object, want] of customCsvLookups(plan)) targets.set(object, await readTargets(client, object, want));
    const resolved = resolveCustomCsv(plan, input.members, targets);
    const problems = resolved.problems.map((p) => `Row ${p.row}: ${p.message}`);
    let created = 0;
    for (let i = 0; i < resolved.rows.length; i += CREATE_BATCH) {
      const batch = resolved.rows.slice(i, i + CREATE_BATCH);
      const results = await client.action(api.objects.createManyScoped, {
        object: input.object, rows: batch.map((r) => r.values), allowInvalidRows: true,
      });
      results.forEach((r, j) => {
        if (r.status === "invalid") problems.push(`Row ${batch[j].row}: ${r.errors.map((e) => e.message).join("; ")}`);
        else created += 1;
      });
    }
    return { created, total: plan.rows.length, problems, ignored: plan.ignored };
  }, publish, onError);
}
