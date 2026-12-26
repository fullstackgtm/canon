/**
 * A visitor's requests from a booking page (docs/calendar-meetings.md, "The booking link"): the free times, and taking one.
 * The checks are the website form's (formHttp.ts). Unlike a form, a filled trap says it failed: a visitor told of a
 * meeting that isn't there would come to it.
 */
import type { Answer, Times } from "../../convex/bookingActions";
import { api } from "../../convex/_generated/api.js";
import { PUBLIC_ID } from "../../convex/lib/calendar/bookings.ts";
import { authBrokerClient, rateLimit } from "../app/api/cli/_lib.ts";
import type { ServiceJwtConfig } from "./canonServiceJwt.ts";
import { formsReachable, json, publicJson, record, tokenOf, visitorHash } from "./formHttp.ts";
import { evidenceSigner } from "./moduleEvidence.ts";

type Booking = { publicId: string; nonce: string; ipHash: string; startAt: number; name: string; email: string; company: string; note: string; zone: string };
export type BookingDeps = {
  env: Record<string, string | undefined>; signer: ServiceJwtConfig | null;
  times(publicId: string): Promise<Times>; book(args: Booking): Promise<Answer>;
  limit(request: Request, what: "times" | "book"): boolean; now(): number;
};
const defaults = (): BookingDeps => ({
  env: process.env, signer: evidenceSigner(), now: Date.now,
  times: (publicId) => authBrokerClient().action(api.bookingActions.times, { publicId }),
  book: (args) => authBrokerClient().action(api.bookingActions.book, args),
  limit: (request, what) => rateLimit(request, `bookings:${what}`, 20),
});

const STATUS: Record<Answer["state"], number> = { booked: 200, taken: 409, invalid: 400, closed: 404, limited: 429, full: 429, unreadable: 503, refused: 503 };
const closed = () => json({ state: "closed" }, 404);
const failed = () => json({ state: "failed" }, 500);
const TEXTS = ["name", "email", "company", "note", "zone"] as const;

/** Both requests name the link; what else is wrong with one is nobody's to learn. */
async function asked(request: Request, deps: BookingDeps, keys: readonly string[]): Promise<Record<string, unknown> & { publicId: string } | null> {
  if (!deps.signer || !formsReachable(deps.env)) return null;
  const body = await publicJson(request, deps.env, 16_384).catch(() => null);
  return record(body) && Object.keys(body).every((k) => keys.includes(k)) && typeof body.publicId === "string" && PUBLIC_ID.test(body.publicId) ? { ...body, publicId: body.publicId } : null;
}

export async function handleTimes(request: Request, deps: BookingDeps = defaults()): Promise<Response> {
  const body = await asked(request, deps, ["publicId"]);
  if (!body) return closed();
  if (!deps.limit(request, "times")) return json({ state: "busy" }, 429);
  try {
    const found = await deps.times(body.publicId);
    return json(found, { open: 200, closed: 404, busy: 429, unreadable: 503 }[found.state]);
  } catch { return failed(); }
}

export async function handleBooking(request: Request, deps: BookingDeps = defaults()): Promise<Response> {
  const body = await asked(request, deps, ["publicId", "token", "startAt", "website", ...TEXTS]);
  if (!body || !deps.signer || typeof body.token !== "string" || typeof body.startAt !== "number" || !Number.isSafeInteger(body.startAt) || TEXTS.some((k) => typeof body[k] !== "string")) return closed();
  if (!deps.limit(request, "book")) return json({ state: "limited" }, 429);
  const token = tokenOf(body.token, deps.signer, body.publicId, deps.now(), "canon-booking");
  if (!token) return json({ state: "stale" }, 400);
  if (body.website) return json({ state: "refused" }, 503);
  const { publicId, startAt } = body, text = (k: (typeof TEXTS)[number]) => body[k] as string;
  try {
    const answer = await deps.book({ publicId, startAt, nonce: token.nonce, ipHash: visitorHash(deps.signer, `canon-booking:${publicId}`, request), name: text("name"), email: text("email"), company: text("company"), note: text("note"), zone: text("zone") });
    return json(answer, STATUS[answer.state]);
  } catch { return failed(); }
}
