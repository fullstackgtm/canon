/** What changed in the workspace's records since a cursor (docs/record-api.md "Change feed"). */
import { api } from "../../../../../convex/_generated/api.js";
import { CHANGES_QUERY, readQuery } from "../_contract.ts";
import { methodNotAllowed, v1Route } from "../_lib.ts";

export const dynamic = "force-dynamic";

export const GET = v1Route<Record<string, never>>(async (client, request) => {
  const params = new URL(request.url).searchParams;
  readQuery(CHANGES_QUERY, params);
  const { cursor, from, limit, objects, events } = Object.fromEntries(params);
  const page = await client.action(api.recordChanges.list, {
    ...(cursor ? { cursor } : {}),
    ...(from ? { from: "start" as const } : {}),
    ...(limit ? { limit: Number(limit) } : {}),
    ...(objects ? { objects: objects.split(",") } : {}),
    ...(events ? { events: events.split(",") } : {}),
  });
  return { status: 200, body: { data: page.changes, cursor: page.cursor, hasMore: page.hasMore } };
});

const { deny, options } = methodNotAllowed(["GET"]);
export { deny as POST, deny as PATCH, deny as PUT, deny as DELETE, options as OPTIONS };
