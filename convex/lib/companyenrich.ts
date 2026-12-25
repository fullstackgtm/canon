/**
 * CompanyEnrich autocomplete through treg.to: free, one domain a call, about
 * 0.5 s, 300 calls a minute on treg's account shared with its other users
 * (observed 2026-10-06). Used beside Crustdata to resolve domain-guessed
 * account names: an exact domain match gave the real name for 30 of 32.
 */
import { tregCall, type TregMeta } from "./treg.ts";
import { normDomain } from "./peopleSources.ts";

export const COMPANYENRICH_AUTOCOMPLETE = "companyenrich.companies.autocomplete";

/** The real name for `domain`, or null when no result has exactly that domain. */
export async function companyNameFor(opts: {
  token: string;
  domain: string;
  meta: TregMeta;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<string | null> {
  const domain = normDomain(opts.domain);
  const rows = await companiesNamed({ ...opts, name: domain });
  return rows.find((row) => row.domain === domain)?.name ?? null;
}

/** Companies autocomplete finds for `name`, best match first. */
export async function companiesNamed(opts: { token: string; name: string; meta: TregMeta; baseUrl?: string; timeoutMs?: number; fetchImpl?: typeof fetch }): Promise<Array<{ name: string; domain: string }>> {
  const res = await tregCall({
    token: opts.token, endpoint: COMPANYENRICH_AUTOCOMPLETE, query: { query: opts.name.trim() }, meta: opts.meta, free: true,
    baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs, fetchImpl: opts.fetchImpl,
  });
  if (res.status === 404) return [];
  if (res.status !== 200) throw new Error(`Company autocomplete failed: HTTP ${res.status}`);
  const { body } = res;
  const rows: unknown = body && typeof body === "object" && "items" in body ? body.items : body;
  if (!Array.isArray(rows)) throw new Error("Invalid company search results");
  const matches = rows.flatMap((row: unknown) => {
    if (!row || typeof row !== "object" || !("name" in row) || !("domain" in row)
      || typeof row.name !== "string" || typeof row.domain !== "string") return [];
    const name = row.name.trim();
    const domain = normDomain(row.domain);
    return name && domain ? [{ name, domain }] : [];
  });
  if (rows.length && !matches.length) throw new Error("Invalid company search results");
  return matches;
}

/** The domain of the company named `name`: the first autocomplete result with exactly that name, or null. */
export async function domainForName(opts: Parameters<typeof companiesNamed>[0]): Promise<string | null> {
  const want = opts.name.trim().toLowerCase();
  return (await companiesNamed(opts)).find((r) => r.name.toLowerCase() === want)?.domain ?? null;
}
