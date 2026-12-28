/**
 * The emails between a mailbox's owner and one person, as threads to read and answer (convex/emailThreads.ts).
 * The emails are untrusted: all of this is plain text.
 *
 * Pure: no database access, no Node-only imports.
 */
import { intakeMailOf, type IntakeMail, type MailPerson } from "../conversations/email.ts";
import { bareMessageId } from "./messageIds.ts";
import { answerSubject, threadSubject } from "./replies.ts";
import { fullTextOf, providerIdOf } from "./theirEmail.ts";

/** One email's text, at most: a list of them goes to the page at once. */
const TEXT_MAX = 10_000;
/** Threads listed of one mailbox. */
export const THREADS_MAX = 10;

/** The email of a thread that an answer continues. Anyone on an email can send another under its Message-ID, so its writer is named too. */
export type Continued = { messageId: string; from: string };
export type ThreadEmail = { id: string; from: MailPerson; /** The owner sent it. */ mine: boolean; at: number; text: string; /** There is more of it. */ cut: boolean };
export type EmailThread = { subject: string; /** Oldest first. */ emails: ThreadEmail[]; continues: Continued; /** Everyone on the email it continues. */ on: MailPerson[] };

const withThem = (mail: IntakeMail, theirs: ReadonlySet<string>) => [mail.from, ...mail.recipients].some((p) => theirs.has(p.email.toLowerCase()));

/** What a mailbox gave for a person's addresses (lower case), as threads, the one written in last first. */
export function threadsWith(raws: readonly unknown[], inbox: string, theirs: ReadonlySet<string>): EmailThread[] {
  const mails = new Map<string, { mail: IntakeMail; raw: unknown }>();
  for (const raw of raws) {
    const mail = intakeMailOf(raw, inbox);
    // An email can lie in two folders.
    if (mail && !(mail.automated && mail.direction === "in") && withThem(mail, theirs)) mails.set(`${mail.messageId} ${mail.from.email}`, { mail, raw });
  }
  // The mailbox says which thread an email is in. Only where it doesn't, emails that share an id are one: a header may name an email of another conversation, or one that isn't here.
  type Group = { mails: Array<{ mail: IntakeMail; raw: unknown }>; ids: Set<string> };
  const groups = new Set<Group>(), byId = new Map<string, Group>();
  for (const one of mails.values()) {
    const { mail } = one;
    const ids = mail.threadId ? [`t:${mail.threadId}`] : [mail.messageId, mail.inReplyTo, ...mail.references].flatMap((id) => (id ? [`m:${id}`] : []));
    const met = new Set(ids.flatMap((id) => byId.get(id) ?? []));
    const group: Group = { mails: [one, ...[...met].flatMap((g) => g.mails)], ids: new Set([...ids, ...[...met].flatMap((g) => [...g.ids])]) };
    for (const g of met) groups.delete(g);
    groups.add(group);
    for (const id of group.ids) byId.set(id, group);
  }
  return [...groups].map(({ mails }): EmailThread => {
    const inOrder = mails.sort((a, b) => a.mail.at - b.mail.at), last = inOrder.at(-1)!.mail;
    return {
      subject: last.subject, continues: { messageId: last.messageId, from: last.from.email.toLowerCase() }, on: [last.from, ...last.recipients],
      emails: inOrder.map(({ mail, raw }) => {
        const text = mail.text || fullTextOf(raw);
        return { id: mail.messageId, from: mail.from, mine: mail.direction === "out", at: mail.at, text: text.slice(0, TEXT_MAX), cut: text.length >= TEXT_MAX };
      }),
    };
  }).sort((a, b) => b.emails.at(-1)!.at - a.emails.at(-1)!.at).slice(0, THREADS_MAX);
}

/** Whether an answer under this subject stays in the thread: mail services thread by subject too. */
export const keepsThread = (threadOf: string, subject: string) => [threadOf, answerSubject(threadOf)].some((s) => s.trim() === subject.trim());

/** The mail service's id of the email an answer continues, among those the owner's mailbox gave for its Message-ID: the one its writer sent, with this person on it, under this subject. */
export function continuedIn(raws: readonly unknown[], inbox: string, { messageId, from }: Continued, theirs: ReadonlySet<string>, subject: string): string | null {
  for (const raw of raws) {
    const mail = intakeMailOf(raw, inbox);
    if (mail && mail.messageId === bareMessageId(messageId) && mail.from.email.toLowerCase() === from.toLowerCase() && withThem(mail, theirs) && [mail.subject, answerSubject(mail.subject)].some((s) => threadSubject(s) === threadSubject(subject))) return providerIdOf(raw);
  }
  return null;
}
