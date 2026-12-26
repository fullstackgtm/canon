/** A workspace whose member Riley, an admin, knows one buyer and one other company, and Canon's own calendar functions over it (tests/calendarSignIn.test.ts, tests/hostedCalendar.test.ts). */
import assert from "node:assert/strict";
import { readCalendar } from "../convex/lib/calendar/ics.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const CALENDAR = ["calendarEvents.ts", "calendarFeeds.ts", "calendarFeedActions.ts", "callSuggestions.ts"] as const;

/** `answer`: whoever Canon's requests reach. `files`: the modules a test calls besides. `scheduled`: what Canon does afterwards. */
export function calendarMember<const F extends readonly string[]>(files: F, { email, buyer }: { email: string; buyer: string }, answer: (url: string, init: RequestInit) => unknown, scheduled: (ref: string, args: any) => unknown = () => undefined) {
  const meetings: Record<string, Record<string, unknown>> = {};
  /** What a private link gives. */
  const link = { text: "" };
  const modules = loadConvex([...CALENDAR, ...files], {
    "lib.ts": (real) => ({ ...real, requireUser: async (ctx: any) => ctx.user, getCurrentUser: async (ctx: any) => ctx.user, requireCap: async (ctx: any) => ctx.user }),
    "objects.ts": (real) => ({
      ...real,
      saveAsCaller: async (_c: unknown, _u: unknown, _o: string, cmd: { op: string; streamId?: string; values: Record<string, unknown> }) => {
        const streamId = cmd.op === "create" ? `meeting-${Object.keys(meetings).length + 1}` : cmd.streamId!;
        meetings[streamId] = { ...meetings[streamId], ...cmd.values };
        return { status: "applied", streamId };
      },
      view: async (_c: unknown, _o: unknown, id: string) => ({ values: meetings[id] ?? {} }),
    }),
    "activityTargets.ts": (real) => ({ ...real, attachTargets: async () => {} }),
    "permissions.ts": (real) => ({ ...real, accessFor: async () => ({ userId: "users:riley", role: "admin" }) }),
    "records.ts": (real) => ({
      ...real, requireCaller: async () => ({ orgId: "organizations:o", userId: "users:riley" }),
      principalClient: () => ({ listRegister: async (_o: string, object: string) => ({ rows: object === "contact" ? [{ id: "contact-grace", values: { email: buyer } }] : object === "account" ? [{ id: "account-northwind", values: { domain: "northwind.example" } }] : [] }), listObjects: async () => ({ rows: [] }) }),
    }),
    // The parser needs a real module; the rest is Canon's own code.
    "lib/calendar/ics.ts": () => ({ readCalendar }),
    "lib/calendar/bounded.ts": () => ({ bounded: (work: () => unknown) => work() }),
    "../engine/src/publicHttp.ts": () => ({ publicHttpGet: async () => ({ status: 200, body: new TextEncoder().encode(link.text) }) }),
  }, { fetch: answer, Buffer, FormData, URLSearchParams, setTimeout: (run: () => void) => setTimeout(run, 0) });
  const riley = { _id: "users:riley", orgId: "organizations:o", name: "Riley", email, role: "admin", isActive: true };
  const db = memoryDb({ users: [riley] });
  const ctx: any = { db, user: riley, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async (_ms: number, ref: unknown, args: unknown) => { await scheduled(String(ref), args); } }, storage: { get: async () => null } };
  const run = async (ref: unknown, args: any): Promise<any> => {
    const [, file, name] = String(ref).split(".");
    if (file === "dealPlays") return { access: {} };
    if (file === "conversations") return { memberEmails: [email], ourTeam: [] };
    const { args: taken = {}, handler } = (modules as Record<string, any>)[`${file}.ts`][name] as { args?: object; handler: (ctx: any, args: any) => Promise<any> };
    // Convex refuses an argument the function doesn't name.
    for (const key of Object.keys(args ?? {})) assert.ok(key in taken, `${file}.${name} takes no "${key}"`);
    return handler(ctx, args);
  };
  Object.assign(ctx, { runQuery: run, runMutation: run, runAction: run });
  return { modules: modules as Record<string, any>, ctx, db, meetings, link, call: (name: string, args: unknown = {}): any => run(`internal.${name}`, args) };
}
