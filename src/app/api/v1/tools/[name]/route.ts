import { methodNotAllowed, v1Route } from "../../_lib.ts";
import { callTool, describeTool, prepareCall, toolKind } from "../../_tools.ts";

export const dynamic = "force-dynamic";
type Params = { name: string };

export const GET = v1Route<Params>(async (_client, _request, { name }) => ({ status: 200, body: describeTool(name) }));

export const POST = v1Route<Params, Awaited<ReturnType<typeof prepareCall>>>(
  (client, request, _params, call) => callTool(client, request, call),
  { kind: ({ name }) => toolKind(name), prepare: (request, { name }) => prepareCall(request, name) },
);

const { deny, options } = methodNotAllowed(["GET", "POST"]);
export { deny as PATCH, deny as PUT, deny as DELETE, options as OPTIONS };
