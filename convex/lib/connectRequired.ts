import { ConvexError } from "convex/values";

/** Account setup required before this operation can run. Paths stay inside Canon. */
export function connectRequired(provider: string, path: string, message: string): never {
  throw new ConvexError({ kind: "connect_required", provider, path, message });
}
