// Calendar Digital Twin: the private iCalendar links of Google Calendar and Outlook. A link serves the text a test
// last put behind it, and 404 once that is gone, as a reset link does.
import { sendJson, sendText, type CalendarSeed, type ParsedRequest } from "../types.ts";

export class CalendarTwin {
  private links = new Map<string, string>();

  constructor(seed?: CalendarSeed) {
    this.reset(seed);
  }

  reset(seed?: CalendarSeed) {
    this.links = new Map(Object.entries(seed?.links ?? {}));
  }

  /** `path`: the real link's, such as /calendar/ical/ada%40example.com/private-1/basic.ics. No text: the link is gone. */
  put(path: string, text: string | null) {
    if (text === null) this.links.delete(path);
    else this.links.set(path, text);
  }

  state() {
    return { links: [...this.links.keys()] };
  }

  handle({ method, path, res }: ParsedRequest): number {
    const text = method === "GET" ? this.links.get(path) : undefined;
    return text === undefined ? sendJson(res, 404, { error: "Not found" }) : sendText(res, 200, text, "text/calendar; charset=utf-8");
  }
}
