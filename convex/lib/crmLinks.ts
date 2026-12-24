/**
 * crmContactValues omits the CRM company, so the ledger projector cannot
 * restore this association. Projection can lag behind the sync, too. Ensure
 * each company exists by domain (fill-only) before linking people by email.
 * The CRM's association wins over the register's guess from the email domain.
 * Each person goes with their ledger stream: the email the CRM has can differ
 * from the one the register has, and linking by it alone adds them again.
 */
import type { RecordClient } from "./recordClient.ts";
import { batchKey } from "./peopleSources.ts";

const BATCH = 1000;
/** A merged contact can cost about 60 reads, and a sync hands over up to 3,000 contacts at once. */
const STREAM_BATCH = 200;

type CrmAccount = { crmId: string; domain?: string; name?: string };
type CrmContact = { crmId: string; email?: string; firstName?: string; lastName?: string; accountCrmId?: string };

type CrmStream = { crmId: string; stream: string | null };

/** `read` (canon.crmContactStreams) for any number of contacts. */
export async function crmStreams(contacts: readonly CrmContact[], read: (crmIds: string[]) => Promise<CrmStream[]>): Promise<CrmStream[]> {
  const out: CrmStream[] = [];
  for (let i = 0; i < contacts.length; i += STREAM_BATCH) out.push(...await read(contacts.slice(i, i + STREAM_BATCH).map((c) => c.crmId)));
  return out;
}

/** The companies to make sure of and the people to link: only contacts with an email at a company with a domain. */
export function crmContactLinks(accounts: readonly CrmAccount[], contacts: readonly CrmContact[], streams: readonly CrmStream[]) {
  const streamOf = new Map(streams.map((s) => [s.crmId, s.stream]));
  const domainOf = new Map(accounts.flatMap((a) => (a.domain?.trim() ? [[a.crmId, { domain: a.domain.trim(), name: a.name?.trim() || a.domain.trim() }] as const] : [])));
  const links = contacts.flatMap((c) => {
    const account = c.accountCrmId ? domainOf.get(c.accountCrmId) : undefined;
    const email = c.email?.trim();
    const stream = streamOf.get(c.crmId);
    // Null: merged into a person whose own contact in this CRM says where they work.
    if (!account || !email || stream === null) return [];
    const fullName = [c.firstName, c.lastName].map((s) => s?.trim()).filter(Boolean).join(" ") || email;
    return [{ accountDomain: account.domain, email, fullName, ...(stream ? { stream } : {}) }];
  });
  const used = new Set(links.map((l) => l.accountDomain));
  return { accounts: [...domainOf.values()].filter((a) => used.has(a.domain)), links };
}

/**
 * Send them: companies first (fill-only), then the links to the companies the register took. `run` names
 * the sync run, so a retry within it replays and a later run applies a changed association again.
 */
export async function linkCrmContacts(client: Pick<RecordClient, "upsertAccounts" | "upsertContacts">, ws: string, source: string, run: string, links: ReturnType<typeof crmContactLinks>) {
  const refused = new Set<string>();
  for (let i = 0; i < links.accounts.length; i += BATCH) {
    const records = links.accounts.slice(i, i + BATCH);
    const out = await client.upsertAccounts(ws, { records, source, idempotencyKey: batchKey(`${source}:links:${run}`, "a", records), fill: "missing" });
    for (const r of out.rejected ?? []) refused.add(records[r.index].domain);
  }
  const wanted = links.links.filter((l) => !refused.has(l.accountDomain));
  let linked = 0;
  for (let i = 0; i < wanted.length; i += BATCH) {
    const records = wanted.slice(i, i + BATCH);
    const out = await client.upsertContacts(ws, { records, source, idempotencyKey: batchKey(`${source}:links:${run}`, "c", records) });
    linked += out.upserted;
  }
  return linked;
}
