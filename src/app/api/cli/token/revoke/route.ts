import { api } from "../../../../../../convex/_generated/api.js";
import { failedAuthLimit, rateLimitResponse } from "../../../../../lib/failedAuthLimit.ts";
import { publicGtmApi } from "../../../gtm/_lib.ts";
import { authBrokerClient, bearerToken, INVALID_CLI_TOKEN, sha256 } from "../../_lib.ts";

export const POST = publicGtmApi(async (request) => {
  const failures = failedAuthLimit(request, "cli:token:revoke");
  if (failures.exhausted()) return rateLimitResponse();

  const token = bearerToken(request);
  if (token?.startsWith("fsgtm_") && await authBrokerClient().mutation(api.cliAuth.revokeFromServer, { tokenHash: sha256(token) })) {
    return Response.json({ ok: true });
  }

  failures.record();
  return Response.json({ error: INVALID_CLI_TOKEN }, { status: 401 });
}, { noStore: true });
