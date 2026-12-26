import { handleTimes } from "../../../../lib/bookingHttp";
import { visitHeaders } from "../../../../lib/visitHeaders";

export const POST = (request: Request) => handleTimes(request);
const unavailable = () => Response.json({ state: "closed" }, { status: 404, headers: visitHeaders() });
export const GET = unavailable, HEAD = unavailable, OPTIONS = unavailable, PUT = unavailable, PATCH = unavailable, DELETE = unavailable;
export const runtime = "nodejs";
