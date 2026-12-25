/**
 * The name of the record a person just opened, taken from the row or link they clicked, so its page can show it before
 * any read answers. It is what that viewer already had on screen: it belongs to their session (viewer-session.ts), which
 * ends with any change of who they are or what they may see. A record the server
 * refused is never named again in that session.
 */
import type { ViewerSession } from "@/lib/viewer-session";

type Opened = { object: string; id: string; name: string; at: number };
/** How long a click names the page it opened. Later, the name may have changed. */
export const OPENED_FOR_MS = 10_000;
const opened = new WeakMap<ViewerSession, Opened>();
const refused = new WeakMap<ViewerSession, Set<string>>();
const keyOf = (object: string, id: string) => JSON.stringify([object, id]);

export function rememberOpened(session: ViewerSession, object: string, id: string, name: string, at = performance.now()): void {
  opened.set(session, { object, id, name, at });
}

export function openedName(session: ViewerSession, object: string, id: string, now = performance.now()): string | null {
  const last = session.isActive() && !refused.get(session)?.has(keyOf(object, id)) ? opened.get(session) : undefined;
  return last && last.object === object && last.id === id && now - last.at < OPENED_FOR_MS ? last.name : null;
}

/** The person's session was told it may not read this record: no click names it again, from a list that has not caught up or otherwise. */
export function refuseOpened(session: ViewerSession, object: string, id: string): void {
  refused.set(session, (refused.get(session) ?? new Set()).add(keyOf(object, id)));
}
