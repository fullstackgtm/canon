import type { ViewerSession } from "./viewer-session.ts";

/** Opens the one Add people dialog the dashboard shell holds (components/crm/add-person.tsx), from any page. */
export const OPEN_ADD_PERSON = "canon:add-person";

const openedBy = new WeakMap<Event, ViewerSession>();

/** `text`: what the box starts with, such as the name a search didn't find. */
export function openAddPerson(session: ViewerSession, text = "") {
  if (!session.isActive()) return;
  const event = new CustomEvent<{ text: string }>(OPEN_ADD_PERSON, { detail: { text } });
  openedBy.set(event, session);
  window.dispatchEvent(event);
}

export function currentAddPerson(session: ViewerSession, event: Event) {
  if (!session.isActive() || openedBy.get(event) !== session) return;
  return (event as CustomEvent<{ text: string }>).detail;
}
