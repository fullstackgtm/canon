/** A person's name as their address or profile spells it. Pure. */

/** Mailboxes that name a team, not a person. */
const SHARED_MAILBOX = new Set([
  "info", "sales", "support", "hello", "contact", "admin", "team", "office", "help", "billing", "marketing",
  "accounts", "careers", "compliance", "customerservice", "enquiries", "finance", "helpdesk", "hr", "inquiries", "invoices", "jobs", "legal", "mail", "press", "privacy", "reception", "security", "service",
]);

export const titled = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
export const slugWords = (slug: string) => slug.split(/[._\-+]+/).filter(Boolean);
/** A part with a digit in it ("jane.doe2", "jane-doe-8a1b") is no part of the name. */
export const personName = (slug: string) => slugWords(slug).filter((w) => !/\d/.test(w)).map(titled).join(" ");

/** Whether an address is a team's, by what stands before its @. */
export const isSharedMailbox = (local: string) => SHARED_MAILBOX.has(local.trim().toLowerCase());

export function nameFromEmail(email: string): string | undefined {
  const box = email.slice(0, email.indexOf("@")).toLowerCase();
  return isSharedMailbox(box) ? undefined : personName(box) || undefined;
}
