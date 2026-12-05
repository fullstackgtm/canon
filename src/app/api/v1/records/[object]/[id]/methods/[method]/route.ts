import { methodNotAllowed, v1Route } from "../../../../../_lib.ts";
import { callMethod, methodRateKind, type MethodParams } from "../../../../../_methods.ts";

export const dynamic = "force-dynamic";

export const POST = v1Route<Required<MethodParams>>((client, request, params) => callMethod(client, request, params), methodRateKind);

const { deny, options } = methodNotAllowed(["POST"]);
export { deny as GET, deny as PATCH, deny as PUT, deny as DELETE, options as OPTIONS };
