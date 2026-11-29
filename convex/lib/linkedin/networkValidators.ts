import { v, type Infer } from "convex/values";
export const networkSource = v.union(v.literal("blitz"), v.literal("fetchin"), v.literal("import"));
export const companyProvider = v.union(v.literal("blitz"), v.literal("fetchin"));
export const networkCompanyResult = v.union(
  v.object({ headcount: v.number(), source: companyProvider }),
  v.object({ headcount: v.null(), source: v.literal("empty") }),
);
export type NetworkCompanyResult = Infer<typeof networkCompanyResult>;
export const networkJob = v.object({ cid: v.string(), co: v.string(), t: v.string(), url: v.optional(v.string()), start: v.union(v.number(), v.null()), end: v.union(v.number(), v.null()) });
export const networkProfile = { publicIdentifier: v.string(), name: v.optional(v.string()), headline: v.optional(v.string()), jobs: v.array(networkJob), source: networkSource };
const date = v.union(v.object({ year: v.number(), month: v.optional(v.number()) }), v.null());
export const importProfile = v.object({ publicIdentifier: v.string(), name: v.optional(v.string()), headline: v.optional(v.string()), source: networkSource,
  exp: v.array(v.object({ cid: v.union(v.string(), v.null()), url: v.optional(v.union(v.string(), v.null())), co: v.optional(v.union(v.string(), v.null())), t: v.optional(v.union(v.string(), v.null())), s: date, e: date })) });
