/**
 * The sign-in name of a local stack's demo workspace. A stack that serves a production build names it "local", the one
 * workspace self-hosted sign-in knows (scripts/perf-impact-screens.ts). In a file of its own because convex/schema.ts
 * reaches lib.ts, and Convex refuses environment variables while it reads the schema.
 */
export const DEV_ORG_CLERK_ID = (process.env.CANONCRM_LOCAL_STACK === "true" && process.env.CANONCRM_LOCAL_DEMO_ORG) || "dev_org_fullstackgtm";
