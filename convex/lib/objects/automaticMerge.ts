import { GROUP_IDS_MAX, linkedinKey } from "./duplicates.ts";

export type Person = {
  id: string;
  born: number;
  updatedAt: number;
  company: string;
  values: Record<string, unknown>;
};
type Facts = { now: number; size: number; dismissed: boolean; worked: readonly string[]; left: readonly string[] };
export type Plan = { survivorId: string; loserIds: string[]; rule: "linkedin" | "email" };
const text = (v: unknown) => typeof v === "string" ? v.normalize("NFC").trim().toLowerCase() : "";
const name = (v: unknown) => text(v).replace(/\s+/g, " ");
const placeholder = /^(?:unknown|none|null|n[./]?a|test|first|last|name|user|admin|contact|info|sales|support|team|staff|office|private|anonymous|linkedin|member|example|deleted|unavailable|redacted|placeholder)$/;
const role = /^(?:accounts?|accounting|admin|billing|bookings?|careers?|contact|customerservice|enquiries|events?|finance|help|hello|hr|info|inquiries|jobs?|legal|mail|marketing|media|noreply|office|operations|orders?|press|reception|recruiting|sales|service|shared|staff|support|team|webmaster)$/;

function personalEmail(value: unknown, parts: string[]) {
  const address = text(value);
  if (!/^[a-z0-9][a-z0-9._+-]*@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(address)) return "";
  const local = address.split(/[+@]/)[0];
  if (local.split(/[._-]/).some(s => role.test(s)) || role.test(local.replace(/[^a-z]/g, ""))) return "";
  // An arbitrary alias can be a shared inbox. Require the mailbox to identify this person.
  const [first, last] = [parts[0], parts[parts.length - 1]].map(s => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/['’-]/g, ""));
  if ([first, last].some(part => !/^[a-z]+$/.test(part) || /^(dr|mr|mrs|ms|prof|jr|sr|ii|iii|iv)$/.test(part))) return "";
  return [first + "." + last, first + last, first[0] + last, first + last[0], last + first, last + first[0]].includes(local) ? address : "";
}

const empty = (value: unknown) => value == null || value === "" || (Array.isArray(value) && !value.length);
export function contained(key: string, value: unknown, kept: unknown): boolean {
  if (empty(value)) return true;
  if (key === "fullName") return name(value) === name(kept);
  if (key === "linkedinUrl") return linkedinKey(text(value)) === linkedinKey(text(kept));
  if (key === "email") return text(value) === text(kept);
  if (Array.isArray(value)) return Array.isArray(kept) && value.every(item => kept.some(k => contained(key === "additionalEmails" ? "email" : "", item, k)));
  if (typeof value === "object" && value) return !!kept && typeof kept === "object" &&
    Object.entries(value).every(([k, v]) => contained("", v, (kept as Record<string, unknown>)[k]));
  return value === kept;
}

export function automaticMerge(rows: readonly Person[], facts: Facts): Plan | { reason: string } {
  if (rows.length !== facts.size || rows.length < 2 || rows.length > GROUP_IDS_MAX ||
    new Set(rows.map(r => r.id)).size !== rows.length || rows.some(r => !r.id || !Number.isFinite(r.born))) return { reason: "Incomplete group" };
  if (!Number.isFinite(facts.now) || rows.some(r => !Number.isFinite(r.updatedAt) || facts.now - r.updatedAt < 86_400_000)) {
    return { reason: "Changed in the last 24 hours" };
  }
  if (facts.dismissed) return { reason: "Marked separate" };
  if (facts.left.length) return { reason: "Changed jobs" };
  const fullName = name(rows[0].values.fullName);
  const parts = fullName.split(" ");
  if (parts.length < 2 || parts.some(p => placeholder.test(p) || !/^\p{L}[\p{L}\p{M}'’-]*\p{L}$/u.test(p)) ||
      rows.some(r => name(r.values.fullName) !== fullName)) return { reason: "Names differ or are incomplete" };
  if (rows.some(r => !r.company || r.company !== rows[0].company)) return { reason: "No common current company" };
  const profiles = rows.map(r => linkedinKey(text(r.values.linkedinUrl), "contact"));
  if (profiles.some((p, i) => !empty(rows[i].values.linkedinUrl) &&
    (!p.startsWith("linkedin.com/in/") || placeholder.test(p.split("/")[2]) || !/^(?:https?:\/\/)?[^/]+\/in\/[^/?#]+\/?(?:[?#].*)?$/i.test(text(rows[i].values.linkedinUrl)))) ||
    new Set(profiles.filter(Boolean)).size > 1) return { reason: "Different or invalid profiles" };
  const emails = rows.map(({ values }) => values.emailStatus != null && values.emailStatus !== "valid" ? [] : [values.email, ...Array.isArray(values.additionalEmails) ? values.additionalEmails : []]
    .map(e => personalEmail(e, parts)).filter(Boolean));
  for (let i = 0; i < rows.length; i++) for (let j = 0; j < i; j++) {
    if (!(profiles[i] && profiles[j]) && !emails[i].some(e => emails[j].includes(e))) return { reason: "No exact match for every pair" };
  }
  const worked = rows.filter(r => facts.worked.includes(r.id));
  if (worked.length > 1) return { reason: "Several people have work" };
  const survivor = worked[0] ?? [...rows].sort((a,b) => a.born - b.born || (a.id < b.id ? -1 : 1))[0];
  const losers = rows.filter(r => r !== survivor);
  if (losers.some(r => Object.entries(r.values).some(([k,v]) => !contained(k, v, survivor.values[k])))) return { reason: "A value would be lost" };
  return { survivorId: survivor.id, loserIds: losers.map(r => r.id).sort(), rule: profiles.every(Boolean) ? "linkedin" : "email" };
}

// Keys and nested payloads can embed either a register id or its stream id.
// Compile once per page, then search the whole row, including pending upgrades.
export function personReferences(ids: string[]) {
  const linked = new Set<string>();
  const tokens = [...new Set(ids)].sort((a, b) => b.length - a.length);
  const pattern = tokens.length ? new RegExp(tokens.map(id => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g") : null;
  function check(row: unknown) {
    if (!pattern) return;
    const text = JSON.stringify(row, (_, value) => typeof value === "bigint" ? String(value) : value);
    for (const [id] of text.matchAll(pattern)) linked.add(id);
  }
  return { check, linked };
}
