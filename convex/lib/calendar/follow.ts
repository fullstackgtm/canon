/**
 * What a new read of a member's calendar changes for the meetings Canon already knows from it (docs/calendar-meetings.md,
 * "What must hold"): which instance each known one is now, which are gone, and which instances are new.
 *
 * Pure: no database access, no Node-only imports.
 */
import type { ReadEvent } from "./ics.ts";
import { isPlannedUid, seriesOf } from "./uid.ts";

/** When a whole series moves, an occurrence is the known one this close to it: under half of a weekly one's week. */
export const SERIES_MOVE_MS = 3.5 * 86_400_000;

/** A calendarEventLinks row. `mine`: this calendar showed it before. */
export type KnownLink = { id: string; icalUid: string; instanceStart: number; startAt: number; canceled: boolean; mine: boolean };

export type Followed = {
  /** The known ones that moved, were called off or came back, or that this calendar shows for the first time. */
  changed: Array<{ id: string; event: ReadEvent }>;
  /** This calendar showed them ahead at the last read, and they are not in it any more. */
  gone: string[];
  /** Instances no known meeting is. */
  fresh: ReadEvent[];
};

/** The start the calendar last gave: a planned meeting's `startAt` is Canon's own. */
export const calendarStart = (link: Pick<KnownLink, "icalUid" | "instanceStart" | "startAt">) => (isPlannedUid(link.icalUid) ? link.instanceStart : link.startAt);

export function follow(
  links: readonly KnownLink[], read: { events: readonly ReadEvent[]; total: number; unreadable: readonly string[]; whole: boolean },
  /** `lastReadAt`: when this calendar was last read well. `until`: how far ahead the read reaches. */
  { lastReadAt, until }: { lastReadAt: number | null; until: number },
): Followed {
  const byUid = new Map<string, KnownLink[]>();
  for (const link of links) byUid.set(link.icalUid, [...(byUid.get(link.icalUid) ?? []), link]);
  const changed: Followed["changed"] = [];
  const matched = new Set<string>();
  const fresh: ReadEvent[] = [];
  const take = (link: KnownLink, event: ReadEvent) => {
    matched.add(link.id);
    if (!link.mine || link.canceled !== event.cancelled || link.icalUid !== event.icalUid || calendarStart(link) !== event.startAt || (!isPlannedUid(link.icalUid) && link.instanceStart !== event.instanceStart)) changed.push({ id: link.id, event });
  };
  const open: ReadEvent[] = [];
  for (const event of read.events) {
    const link = byUid.get(event.icalUid)?.find((l) => !matched.has(l.id) && (isPlannedUid(l.icalUid) || l.instanceStart === event.instanceStart));
    if (link) take(link, event);
    else open.push(event);
  }
  // Each pair of the nearest first, one to one.
  const paired = new Set<ReadEvent>();
  const pair = (known: (event: ReadEvent) => readonly KnownLink[]) => {
    const pairs = open.filter((event) => !paired.has(event)).flatMap((event) => known(event).filter((l) => !matched.has(l.id))
      .map((link) => ({ link, event, apart: Math.abs(calendarStart(link) - event.startAt) })))
      .filter((p) => p.event.single || p.apart <= SERIES_MOVE_MS).sort((a, b) => a.apart - b.apart || a.event.startAt - b.event.startAt);
    for (const { link, event } of pairs) {
      if (matched.has(link.id) || paired.has(event)) continue;
      paired.add(event);
      take(link, event);
    }
  };
  // A single event is its UID; a moved series pairs each meeting with the nearest occurrence nobody else is.
  pair((event) => byUid.get(event.icalUid) ?? []);
  // "This and following events" ends the series and begins one with a UID of its own.
  pair((event) => (event.single || event.cancelled ? [] : links
    .filter((l) => l.icalUid !== event.icalUid && seriesOf(l.icalUid) === seriesOf(event.icalUid) && !l.canceled && calendarStart(l) > (lastReadAt ?? Infinity))));
  // A planned meeting that was made to repeat in the calendar stays the one meeting Canon planned.
  for (const event of open) if (!paired.has(event) && !event.cancelled && !(isPlannedUid(event.icalUid) && byUid.has(event.icalUid))) fresh.push(event);
  const unread = new Set(read.unreadable);
  const gone = lastReadAt === null || !read.whole || !read.total ? [] : links
    .filter((l) => l.mine && !matched.has(l.id) && !l.canceled && !unread.has(l.icalUid) && calendarStart(l) > lastReadAt && calendarStart(l) <= until)
    .map((l) => l.id);
  return { changed, gone, fresh };
}
