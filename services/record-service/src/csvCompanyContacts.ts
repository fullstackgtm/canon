import { z } from "zod";

export const LEGACY_CSV_WRITE_BATCH = 20;
const MAX_FILE_ROWS = 25_000;
export const CsvCompanyLookup = z.strictObject({
  csvCompanyImport: z.string().regex(/^contact-[0-9a-f]{16}$/),
  fileRows: z.number().int().min(1).max(MAX_FILE_ROWS),
});
export type CsvCompanyLookup = z.infer<typeof CsvCompanyLookup>;

const contactIds = z.array(z.string().regex(/^con_[A-Za-z0-9_-]{1,60}$/));
export const CsvCompanyReply = CsvCompanyLookup.extend({ workspaceId: z.string(), ids: contactIds.max(MAX_FILE_ROWS) })
  .refine(({ ids, fileRows }) => ids.length <= fileRows && new Set(ids).size === ids.length);
export type CsvCompanyReply = z.infer<typeof CsvCompanyReply>;

const batch = z.object({
  ids: contactIds.max(LEGACY_CSV_WRITE_BATCH),
  upserted: z.number().int(),
  rejected: z.array(z.object({ index: z.number().int().nonnegative() })).max(LEGACY_CSV_WRITE_BATCH).optional(),
});

export function csvCompanyBatchIds(receipt: unknown, remaining: number): string[] {
  const result = batch.safeParse(receipt);
  if (!result.success) throw new Error("Invalid CSV Company batch.");
  const { ids, upserted, rejected = [] } = result.data;
  const capacity = Math.min(LEGACY_CSV_WRITE_BATCH, remaining);
  if (upserted !== ids.length || ids.length + rejected.length > capacity || rejected.some(r => r.index >= capacity)) {
    throw new Error("Inconsistent CSV Company batch.");
  }
  return ids;
}
