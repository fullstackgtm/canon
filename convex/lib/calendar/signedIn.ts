"use node";
/**
 * A calendar its owner signed in to with Google or Microsoft (docs/calendar-meetings.md, "Signing in"), for Node actions
 * only: the requests, over the ones a mailbox's reads use (lib/email/gmailWire.ts, graphWire.ts), with the same failures.
 * providers.ts says what the answers mean. Nothing here can change a calendar.
 */
import { read as googleRead } from "../email/gmailWire.ts";
import { GOOGLE_CALENDAR } from "../email/google.ts";
import { read as graphRead, whoSignedIn } from "../email/graphWire.ts";
import { GRAPH } from "../email/microsoft.ts";
import { MailboxError, type SignInProvider } from "../email/ownMailbox.ts";
import type { Tokens } from "../email/signInWire.ts";
import type { CalendarRead } from "./ics.ts";
import { calendarOf, GOOGLE_FIELDS, googleEvent, googleOwner, GRAPH_FIELDS, graphEvent, graphMasterOf, type Days } from "./providers.ts";

/** Events one page holds at most, and pages one read takes; a calendar with more is not whole. */
const GOOGLE_PAGE = 2500, GOOGLE_PAGES = 10, GRAPH_PAGE = 500, GRAPH_PAGES = 50;
/** Series whose UID has to be asked for by itself. */
const MASTERS_MAX = 100;

const day = (at: number) => new Date(at).toISOString();
type Opened = { read: CalendarRead; /** Whose calendar it is, where it says so. */ address: string | null };

async function google(box: Tokens, days: Days, known: string | null, fallback: string): Promise<Opened> {
  type Page = { summary?: unknown; items?: unknown; nextPageToken?: unknown };
  const events = (options: Record<string, string>) => googleRead<Page>(box, `${GOOGLE_CALENDAR}/calendars/primary/events?${new URLSearchParams({ fields: GOOGLE_FIELDS, ...options })}`);
  const items: unknown[] = [];
  let title: unknown, next: string | null = null;
  for (let page = 0; page < GOOGLE_PAGES && (page === 0 || next); page++) {
    const got: Page = await events({ singleEvents: "true", timeMin: day(days.from), timeMax: day(days.far), maxResults: String(GOOGLE_PAGE), ...(next ? { pageToken: next } : {}) });
    title = got.summary;
    if (Array.isArray(got.items)) items.push(...got.items as unknown[]);
    next = typeof got.nextPageToken === "string" ? got.nextPageToken : null;
  }
  // One that has events, deleted ones too, only has none in these days.
  const other = items.length ? [] : (await events({ maxResults: "1", showDeleted: "true" })).items;
  const address = known ?? googleOwner(title, items);
  return { address, read: calendarOf(items.map((item) => googleEvent(item, address ?? fallback)), days, { complete: !next, any: Array.isArray(other) && other.length > 0 }) };
}

async function microsoft(box: Tokens, days: Days, known: string | null, fallback: string): Promise<Opened> {
  type Page = { value?: unknown; "@odata.nextLink"?: unknown };
  const get = <T>(path: string) => graphRead<T>(box, path, { headers: { Prefer: 'outlook.timezone="UTC"' } });
  const items: unknown[] = [];
  let next: string | null = `/me/calendarView?${new URLSearchParams({ startDateTime: day(days.from), endDateTime: day(days.far), $select: GRAPH_FIELDS, $top: String(GRAPH_PAGE) })}`;
  for (let page = 0; page < GRAPH_PAGES && next; page++) {
    const got: Page = await get<Page>(next);
    if (Array.isArray(got.value)) items.push(...got.value as unknown[]);
    const link = got["@odata.nextLink"];
    // One that leads elsewhere is not followed, and what it held is missing.
    if (typeof link === "string" && !link.startsWith(`${GRAPH}/`)) break;
    next = typeof link === "string" ? link.slice(GRAPH.length) : null;
  }
  const masters = new Map<string, string>();
  for (const id of [...new Set(items.flatMap((item) => graphMasterOf(item) ?? []))].slice(0, MASTERS_MAX)) {
    // One that is gone meanwhile leaves its occurrences without a name.
    const { iCalUId } = await get<{ iCalUId?: unknown }>(`/me/events/${encodeURIComponent(id)}?$select=iCalUId`).catch((cause: unknown) => { if (cause instanceof MailboxError && cause.problem === "refused") return { iCalUId: null }; throw cause; });
    if (typeof iCalUId === "string" && iCalUId) masters.set(id, iCalUId);
  }
  const any = items.length ? [] : (await get<Page>("/me/calendar/events?$top=1&$select=id")).value;
  const address = known ?? ((await whoSignedIn(await box.token())).address || null);
  return { address, read: calendarOf(items.map((item) => graphEvent(item, address ?? fallback, masters.get(graphMasterOf(item) ?? ""))), days, { complete: !next, any: Array.isArray(any) && any.length > 0 }) };
}

/** The member's own calendar over `days`. `known`: whose it is, when Canon knows; `fallback`: who the member is in Canon otherwise. */
export const readSignedIn = (provider: SignInProvider, box: Tokens, days: Days, known: string | null, fallback: string): Promise<Opened> => (provider === "google" ? google : microsoft)(box, days, known, fallback);
