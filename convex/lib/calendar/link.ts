/**
 * The address a person pastes for their calendar: whose it is and which provider's, or what they copied instead of it.
 *
 * Pure: no database access, no Node-only imports.
 */
export type CalendarProvider = "google" | "microsoft" | "other";
export type CalendarLink = { url: string; provider: CalendarProvider; /** Whose calendar, where the address says so. */ address?: string };

const EMAIL = /^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/;

export function calendarLink(pasted: string): CalendarLink | { problem: string } {
  let url: URL;
  try {
    url = new URL(pasted.trim().replace(/^webcals?:/i, "https:"));
  } catch {
    return { problem: "That is not a web address. Copy the whole link, from https to .ics." };
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return { problem: "Canon reads only links that begin with https://." };
  url.hash = "";
  const host = url.hostname.toLowerCase();
  if (host === "calendar.google.com" || (host === "www.google.com" && url.pathname.startsWith("/calendar"))) {
    const [, calendar, kind] = /^\/calendar\/ical\/([^/]+)\/([^/]+)\/[^/]+\.ics$/.exec(url.pathname) ?? [];
    if (!calendar) return { problem: "That link opens Google Calendar itself. Copy the one under “Secret address in iCal format”." };
    if (kind === "public") return { problem: "That is the public address, which leaves out who is invited. Copy the one under “Secret address in iCal format”." };
    let address = "";
    try { address = decodeURIComponent(calendar).toLowerCase(); } catch { /* an address nobody can read is not used */ }
    return { url: url.href, provider: "google", ...(EMAIL.test(address) && !address.endsWith(".calendar.google.com") ? { address } : {}) };
  }
  if (/^outlook\.(office365|office|live)\.(com|us)$/.test(host)) {
    if (!/\/calendar\.(ics|html)$/i.test(url.pathname)) return { problem: "That link opens Outlook itself. Publish the calendar first, then copy its ICS link." };
    url.pathname = url.pathname.replace(/\.html$/i, ".ics");
    return { url: url.href, provider: "microsoft" };
  }
  return { url: url.href, provider: "other" };
}
