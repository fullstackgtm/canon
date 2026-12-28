/**
 * One email a buyer wrote, for the mailbox's owner to read and answer in Canon (convex/theirEmail.ts): its text, the names
 * of its files, and who else was on it. The email is untrusted: all of this is plain text, and nothing in it is loaded.
 *
 * Pure: no database access, no Node-only imports.
 */
import { intakeMailOf, mailTextOf, type MailPerson } from "../conversations/email.ts";
import { colleagueName, nameOf } from "./colleagues.ts";
import { CC_MAX, readCc } from "./deal.ts";
import { languageOf, type Known } from "./languages.ts";
import { isAutomated, MODEL_MIN_CHARS } from "./replies.ts";

const TEXT_MAX = 50_000;
const FILES_NAMED = 20;
/** People on one email that are looked at. */
export const PEOPLE_READ = 50;

export type TheirEmail = {
  from: MailPerson; at: number;
  /** What they wrote, above the email they answer. */
  text: string;
  /** The whole email, where it has more than that: an answer written between the quoted lines is only here. */
  whole: string | null;
  /** The names of its files. */
  files: string[];
  /** Files past the ones named. */
  moreFiles: number;
  /** Pictures inside the text, such as a logo in a signature. */
  pictures: number;
  /** Everyone on its To and Cc. */
  recipients: MailPerson[];
};

const squeezed = (text: string) => text.replace(/\s+/g, " ").trim();
/** A file's name without what could hide it or turn it around. */
const shownName = (name: unknown) => (typeof name === "string" ? name : "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) || "A file without a name";

/** All of an email's text. */
export const fullTextOf = (raw: unknown) => mailTextOf(raw).trim().slice(0, TEXT_MAX);
/** What the mail service continues an email's thread by. */
export function providerIdOf(raw: unknown): string | null {
  const { provider_id, id } = raw as { provider_id?: unknown; id?: unknown };
  return [provider_id, id].find((x): x is string => typeof x === "string" && x !== "") ?? null;
}

/** One email a mailbox gave (Unipile's shape), or null for one its owner deleted or that isn't somebody else's. */
export function theirEmailOf(raw: unknown, inbox: string): TheirEmail | null {
  const mail = intakeMailOf(raw, inbox);
  if (!mail || mail.direction === "out") return null;
  const all = fullTextOf(raw);
  const text = mail.text || all;
  const attachments = ((raw as { attachments?: unknown }).attachments ?? []) as unknown;
  const files = (Array.isArray(attachments) ? attachments : []) as Array<{ name?: unknown; mime?: unknown; cid?: unknown; inline?: unknown } | null>;
  const isPicture = (f: (typeof files)[number]) => /^image\//i.test(String(f?.mime ?? "")) && (f?.inline === true || (f?.inline === undefined && Boolean(f?.cid)));
  const attached = files.filter((f) => !isPicture(f)).map((f) => shownName(f?.name));
  return {
    from: mail.from, at: mail.at, text, whole: squeezed(all) === squeezed(text) ? null : all,
    files: attached.slice(0, FILES_NAMED), moreFiles: Math.max(0, attached.length - FILES_NAMED), pictures: files.length - attached.length, recipients: mail.recipients,
  };
}

/**
 * The email a waiting reply is about, among those a mailbox gave for its Message-ID: anyone who was on an email knows that
 * id and can send another under it, so it has to come from who wrote this one. `providerId` is what the mail service
 * continues its thread by.
 */
export function writtenBy(raws: readonly unknown[], inbox: string, wrote: (address: string) => boolean): { mail: TheirEmail; providerId: string | null } | null {
  for (const raw of raws) {
    const mail = theirEmailOf(raw, inbox);
    if (!mail || !wrote(mail.from.email.toLowerCase())) continue;
    return { mail, providerId: providerIdOf(raw) };
  }
  return null;
}

/** The language it is in: null for one Canon can't name, and "short" where there are too few words to tell. */
export const languageIn = (text: string): Known | null | "short" => languageOf(text) ?? (text.trim().length >= MODEL_MIN_CHARS ? null : "short");

/** `own`: another address of the person answered, such as the one they wrote from. */
export type InCopy = { address: string; name: string; own?: true };
/** Why someone on their email is not on the answer: on our side, a machine, may not be written to, or past what one email copies. */
export type LeftOut = InCopy & { why: "team" | "automated" | "barred" | "full" | "address" };

/**
 * Who else an answer goes to: everyone on their email but the address it is sent to (`to`) and the one answering
 * (`mine`). It is sent to the address on their record, so one of theirs it isn't (`own`) stays in copy: they may have written
 * from it. Whoever stays out is said, with the reason.
 */
export function answerTo(on: readonly MailPerson[], is: { to: (address: string) => boolean; own: (address: string) => boolean; mine: (address: string) => boolean; team: (address: string) => boolean; barred: (address: string) => boolean }): { cc: InCopy[]; left: LeftOut[] } {
  const cc: InCopy[] = [], left: LeftOut[] = [];
  for (const [address, person] of new Map(on.map((p) => [p.email.toLowerCase(), p]))) {
    if (is.to(address) || is.mine(address)) continue;
    const who = { address, name: colleagueName({ address, ...nameOf(person.name) }), ...(is.own(address) && { own: true as const }) };
    const why = is.team(address) ? "team" : isAutomated(new Map(), address) ? "automated" : is.barred(address) ? "barred" : readCc([address], null).problem ? "address" : cc.length >= CC_MAX ? "full" : null;
    if (why) left.push({ ...who, why });
    else cc.push(who);
  }
  return { cc, left };
}
