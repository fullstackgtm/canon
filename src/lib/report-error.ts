import { errorReport } from "./error-report.ts";

const sent = new Set<string>();

/**
 * Tell operators a page, or a part of one, failed for this person. Each failure is sent once per page load. The server
 * keeps only what convex/lib/errorText.ts recognises, never the text.
 */
export function reportError(error: unknown) {
  if (typeof window === "undefined") return;
  // A digest means the server threw and has reported it (src/instrumentation.ts).
  if (error instanceof Error && "digest" in error && error.digest) return;
  const report = errorReport(error);
  const path = window.location.pathname;
  const key = `${path} ${report.message.replace(/Request ID: \w+/, "")}`;
  if (sent.has(key) || sent.size >= 20) return;
  sent.add(key);
  void fetch("/api/public/client-error", {
    method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ path, ...report }),
  }).catch(() => {});
}
