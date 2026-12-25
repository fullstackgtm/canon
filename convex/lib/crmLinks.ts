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

export type CrmAccount = { crmId: string; domain?: string; name?: string };
export type CrmContact = { crmId: string; email?: string; firstName?: string; lastName?: string; accountCrmId?: string };

type CrmStream = { crmId: string; stream: string | null };

/** `read` (canon.crmContactStreams) for any number of contacts. */
export async function crmStreams(contacts: readonly CrmContact[], read: (crmIds: string[]) => Promise<CrmStream[]>): Promise<CrmStream[]> {
  const out: CrmStream[] = [];
  for (let i = 0; i < contacts.length; i += STREAM_BATCH) out.push(...await read(contacts.slice(i, i + STREAM_BATCH).map((c) => c.crmId)));
  return out;
}

const nameOf = (c: CrmContact) => [c.firstName, c.lastName].map((s) => s?.trim()).filter(Boolean).join(" ") || c.email?.trim() || "Unknown";

/**
 * The companies to make sure of and the people to link by domain and email. `byId`: people Canon knows where the CRM
 * gives the person no email or their company no website, so the register can only take the link by its own ids.
 */
export function crmContactLinks(accounts: readonly CrmAccount[], contacts: readonly CrmContact[], streams: readonly CrmStream[]) {
  const streamOf = new Map(streams.map((s) => [s.crmId, s.stream]));
  const domainOf = new Map(accounts.flatMap((a) => (a.domain?.trim() ? [[a.crmId, { domain: a.domain.trim(), name: a.name?.trim() || a.domain.trim() }] as const] : [])));
  const links = contacts.flatMap((c) => {
    const account = c.accountCrmId ? domainOf.get(c.accountCrmId) : undefined;
    const email = c.email?.trim();
    const stream = streamOf.get(c.crmId);
    // Null: merged into a person whose own contact in this CRM says where they work.
    if (!account || !email || stream === null) return [];
    return [{ accountDomain: account.domain, email, fullName: nameOf(c), ...(stream ? { stream } : {}) }];
  });
  const used = new Set(links.map((l) => l.accountDomain));
  const byId = contacts.flatMap((c) => {
    const email = c.email?.trim();
    const stream = streamOf.get(c.crmId);
    if (!c.accountCrmId || !stream || (email && domainOf.has(c.accountCrmId))) return [];
    return [{ crmId: c.crmId, accountCrmId: c.accountCrmId, stream, fullName: nameOf(c), ...(email ? { email } : {}) }];
  });
  return { accounts: [...domainOf.values()].filter((a) => used.has(a.domain)), links, byId };
}

/**
 * Send them: companies first (fill-only), then the links to the companies the register took. `run` names
 * the sync run, so a retry within it replays and a later run applies a changed association again.
 */
export async function linkCrmContacts(client: Pick<RecordClient, "upsertAccounts" | "upsertContacts">, ws: string, source: string, run: string, links: Pick<ReturnType<typeof crmContactLinks>, "accounts" | "links">) {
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

/** Put people the register has (by their ledger stream) at companies it has, by its ids. */
export async function linkCrmContactsById(client: Pick<RecordClient, "upsertContacts">, ws: string, source: string, run: string, links: ReadonlyArray<{ accountId: string; stream: string; fullName: string; email?: string }>) {
  for (let i = 0; i < links.length; i += BATCH) {
    const records = links.slice(i, i + BATCH);
    await client.upsertContacts(ws, { records, source, idempotencyKey: batchKey(`${source}:links:${run}`, "i", records) });
  }
}
