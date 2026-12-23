export const validCreationTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000;

export function crmCreatedAt(rawData: unknown, provider?: "hubspot" | "salesforce"): number | undefined {
  const raw = rawData as { CreatedDate?: unknown; createdate?: unknown; properties?: { createdate?: unknown }; createdAt?: unknown } | undefined;
  const candidates = [
    ...(provider === "hubspot" ? [] : [raw?.CreatedDate]),
    ...(provider === "salesforce" ? [] : [raw?.createdAt, raw?.createdate, raw?.properties?.createdate]),
  ];
  for (const value of candidates) {
    if (validCreationTime(value)) return value;
    if (typeof value !== "string") continue;
    const t = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
    if (validCreationTime(t)) return t;
  }
}

export function importedDealCreatedAt(row: Readonly<Record<string, unknown>> | null) {
  if (!row || row.origin || row.copyOf || (row.crmProvider !== "salesforce" && row.crmProvider !== "hubspot")) return;
  return crmCreatedAt(row.rawData, row.crmProvider);
}
