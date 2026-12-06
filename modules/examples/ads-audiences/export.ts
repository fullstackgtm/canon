export const PLATFORMS = ["google", "meta", "linkedin", "x"] as const;
export type Platform = typeof PLATFORMS[number];
export type Person = { email?: unknown; phone?: unknown; additionalEmails?: unknown; additionalPhones?: unknown };

// Google CSV (including Gmail dot removal and E.164 + before hashing):
// https://support.google.com/google-ads/answer/10589050
// Meta customer lists: https://www.facebook.com/business/help/2082575038703844
// Meta normalization: https://developers.facebook.com/docs/marketing-api/audiences/guides/custom-audiences/v25.0/
// LinkedIn SHA-256 email CSV: https://www.linkedin.com/help/lms/answer/a1489764
// X prehashed lists: https://help.x.com/en/business-and-advertising/lists
export function normalizeEmail(value: unknown, platform: Platform): string {
  if (typeof value !== "string") return "";
  const email = value.toLowerCase().replace(/\s/g, "");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return "";
  const [local, domain] = email.split("@");
  return platform === "google" && (domain === "gmail.com" || domain === "googlemail.com") ? `${local.replaceAll(".", "")}@${domain}` : email;
}

export function normalizePhone(value: unknown): string {
  if (typeof value !== "string") return "";
  const phone = value.trim().replace(/[\s().-]/g, "");
  // No inferred country: a national number would silently match the wrong person.
  if (!/^\+[1-9]\d{6,14}$/.test(phone)) return "";
  return phone;
}

export async function sha256(value: string): Promise<string> {
  if (!value) return "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// A file past this many rows would exceed Convex value limits once encoded (1 MiB strings, 8,192-item arrays).
export const MAX_ROWS = 5000;

const extras = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
export async function exportRows(people: readonly Person[], platform: Platform, personal: boolean) {
  const rows: Array<Record<string, string>> = [];
  let usable = 0;
  const seen = new Set<string>();
  for (const person of people) {
    const emails = [...new Set([person.email, ...(personal ? extras(person.additionalEmails) : [])].map((e) => normalizeEmail(e, platform)).filter(Boolean))];
    const phones = platform === "google" || platform === "meta" ? [...new Set([person.phone, ...(personal ? extras(person.additionalPhones) : [])].map((p) => normalizePhone(p)).filter(Boolean))] : [];
    if (!emails.length && !phones.length) continue;
    usable++;
    // One row per alternate identifier avoids silently dropping identifiers beyond a platform's column cap.
    for (let i = 0; i < Math.max(emails.length, phones.length); i++) {
      const email = await sha256(emails[i] ?? ""), phone = await sha256(platform === "meta" ? (phones[i] ?? "").replace(/^\+/, "") : phones[i] ?? "");
      const key = `${email}:${phone}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (rows.length >= MAX_ROWS) throw new Error(`This file would have more than ${MAX_ROWS.toLocaleString("en-US")} rows. Split the audience, or leave out personal identifiers.`);
      rows.push({ email, phone, empty: "" });
    }
  }
  return { rows, usable, skipped: people.length - usable };
}
