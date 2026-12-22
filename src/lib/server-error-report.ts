import type { ErrorReport } from "../../convex/lib/errorText.ts";
import { api } from "../../convex/_generated/api.js";
import { authBrokerClient } from "../app/api/cli/_lib.ts";

let sending = 0;

/** Hand a failure to Convex, where operators see it. Callers don't wait for this: it must never slow or fail the request it is about. */
export async function reportServerError(source: "browser" | "server", path: string, { message, at, ref }: ErrorReport): Promise<void> {
  // While Convex is slow, reports about it would pile up behind it.
  if (sending >= 10) return;
  sending++;
  try {
    await authBrokerClient().mutation(api.appErrors.record, { source, path: path.slice(0, 500), message: message.slice(0, 2000), at: at?.slice(0, 200), ref: ref?.slice(0, 40), release: process.env.RELEASE_GIT_SHA });
  } catch {
    // The reason can quote the response, so it stays out of the log.
    console.error("Could not record an app error");
  } finally {
    sending--;
  }
}
