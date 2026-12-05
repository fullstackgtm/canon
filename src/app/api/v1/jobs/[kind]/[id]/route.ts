import { methodNotAllowed, v1Route } from "../../../_lib.ts";
import { readJob } from "../../../_methods.ts";

export const dynamic = "force-dynamic";

export const GET = v1Route<{ kind: string; id: string }>((client, _request, { kind, id }) => readJob(client, kind, id));

const { deny, options } = methodNotAllowed(["GET"]);
export { deny as POST, deny as PATCH, deny as PUT, deny as DELETE, options as OPTIONS };
