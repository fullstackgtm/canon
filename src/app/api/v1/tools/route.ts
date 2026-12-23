import { methodNotAllowed, v1Route } from "../_lib.ts";
import { listTools } from "../_tools.ts";

export const dynamic = "force-dynamic";
export const GET = v1Route<Record<string, never>>(async () => ({ status: 200, body: listTools() }));

const { deny, options } = methodNotAllowed(["GET"]);
export { deny as POST, deny as PATCH, deny as PUT, deny as DELETE, options as OPTIONS };
