import { webPagesRequest } from "./webPages.ts";

export type WebWatchRequest = { urls: string[]; domain: string };
export function webWatchRequest(args: Record<string, unknown>): WebWatchRequest {
  if (Object.keys(args).some(k => !["urls", "domain"].includes(k))) throw new Error("A watch reads evidence URLs and an optional company domain only.");
  if (args.urls == null && args.domain == null) return { urls: [], domain: "" };
  if (typeof args.domain !== "string") throw new Error("A watch reads evidence URLs and an optional company domain only.");
  const urls = webPagesRequest({ urls: args.urls }).urls!;
  const domain = args.domain ? webPagesRequest({ domain: args.domain }).domain! : "";
  if (domain && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain)) throw new Error("Jobs watches require a domain.");
  return { urls, domain };
}
