import { handleBooking } from "../../../lib/bookingHttp";
import { visitHeaders } from "../../../lib/visitHeaders";

export const POST = (request: Request) => handleBooking(request);
const unavailable = () => Response.json({ state: "closed" }, { status: 404, headers: visitHeaders() });
export const GET = unavailable, HEAD = unavailable, OPTIONS = unavailable, PUT = unavailable, PATCH = unavailable, DELETE = unavailable;
export const runtime = "nodejs";
