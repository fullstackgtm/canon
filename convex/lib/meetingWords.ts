/**
 * What a meeting says in its own words: its title, notes and location. They can name whoever it is with or about, so a
 * caller reads them only when they see every person, company, deal and other record it is linked to, and each person's
 * company. Otherwise the meeting stands, as "Meeting", with its time and outcome and without its words.
 *
 * Every read answers by this one rule, and shows only words read together with the links they were judged by. Lists and
 * searches keep it in the caller's record client (lib/scopedRecordClient.ts), which takes the words from Convex with the
 * links: the record service can be a moment behind. A Convex query can't judge a company or person, so it leaves the
 * words out and names the meeting for an action to admit (permissions.ts sightJudge). What a meeting used to say was
 * said of links it may no longer have, so history and the change feed leave the words out for every role that some
 * meeting's may be withheld from. The links' ids stay: they say nothing by themselves.
 *
 * Pure: no Convex runtime, no Node-only imports.
 */
import { hasOwnerField, hiddenFields, may, ownerScope, type Access } from "./access.ts";
import { isCustomObjectName } from "../../modules/kernel/reportLanguage.ts";

export const MEETING_WORDS: readonly string[] = ["title", "notes", "location"];
/** What a list request names them by: `recordTitle` is the title too (objects/listSpec.ts SYSTEM_LIST_FIELDS). */
export const WORD_COLUMNS: readonly string[] = [...MEETING_WORDS, "recordTitle"];
const LINKS: readonly string[] = ["contactId", "accountId", "dealId"];
/** What a meeting's title reads as to someone who may not have its words. */
export const UNNAMED_MEETING = "Meeting";

/** The role never reads a meeting's words: it can't tell whom any meeting is with. */
export const neverSaysWords = (access: Access): boolean =>
  !may(access, "contact", "read") || LINKS.some((f) => hiddenFields(access, "meeting").includes(f));

/**
 * What a meeting can be with or about, with the workspace's own objects. A lookup to a task, note, call or product is
 * none of these: hiding a teammate's to-do hides no one a meeting could name, and counting it would take meeting titles
 * from filters and history for every role whose tasks are private.
 */
const LINKED: readonly string[] = ["account", "contact", "deal", "lead"];
/** Whether some meeting may be linked to a record the role doesn't show. A role that sees them all reads every meeting's words. */
export const mayWithholdWords = (access: Access): boolean => neverSaysWords(access)
  || Object.keys(access.rules).some((object) => (LINKED.includes(object) || isCustomObjectName(object)) && ownerScope(access, object, object === "deal" || hasOwnerField(object)) !== null);

const without = <T extends object>(held: T): T => Object.fromEntries(Object.entries(held).filter(([field]) => !MEETING_WORDS.includes(field))) as T;

/** A meeting's record or list row without its words. */
export function withoutWords<R extends { title: string; values: object; meta?: object }>(row: R): R & { withheld: true } {
  return { ...row, title: UNNAMED_MEETING, values: without(row.values), ...(row.meta ? { meta: without(row.meta) } : {}), withheld: true };
}

/** Whether a write to a meeting needs its words read: it changes them, or a link that decides who reads them (`links`: linkFields). */
export const touchesWords = (fields: readonly string[], links: readonly string[]): boolean => fields.some((f) => MEETING_WORDS.includes(f) || links.includes(f));

/**
 * What an action admits a meeting's words by: the meeting and all it was linked to when the caller was judged. One
 * linked to someone else since has another key, so what was said of the old links admits nothing.
 */
export const meetingKey = (id: string, links: readonly string[]): string => `${id}:${[...new Set(links)].sort().join(",")}`;

/** The meeting's fields that link it to a record that can be hidden: its own three, and the workspace's lookups to one. */
export const linkFields = (def: { fields: readonly { apiName: string; type: string; lookupTo?: string }[] }): string[] =>
  def.fields.flatMap((f) => (f.type === "lookup" && f.lookupTo && (LINKED.includes(f.lookupTo) || isCustomObjectName(f.lookupTo)) ? [f.apiName] : []));

/** Whom a meeting is with and what it is about, as Convex holds it (activityTargets.partiesOfMeetings): the companies and people only the record service can judge, whether anything else is `unseen`, the meeting's `key`, and what it `says`, read at the same moment. */
export type MeetingParties = { id: string; key: string; accounts: string[]; contacts: string[]; unseen: boolean; says: MeetingSays };
/** A meeting's title as a record shows it, and its words by field. */
export type MeetingSays = { title: string; values: Record<string, string | null> };
/** A meeting whose words the caller may have: the key that admits them, and the words themselves, absent for a role that sees every meeting's. */
export type ReadableMeeting = { key: string; says?: MeetingSays };

/** A list row with the meeting's words as they were judged, in place of those it came with. */
export const withSaid = <R extends { title: string; values: object }>(row: R, says: MeetingSays | undefined): R => (!says ? row
  : { ...row, title: says.title, values: Object.fromEntries(Object.entries(row.values).map(([field, value]) => [field, MEETING_WORDS.includes(field) ? says.values[field] ?? null : value])) });
