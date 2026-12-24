/** Who is reading or changing the workspace's recipes and modules, and whether they may decide. */
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { agentClientOf, getCurrentUser } from "../lib";
import { can } from "./capabilities";

export const mayEdit = (user: Doc<"users">) => can(user, "recipes.decide");

/** Who is asking: a person, or their agent (lib.ts agentClientOf), which may read and propose but never decide. */
type Caller = { user: Doc<"users">; agent: string | null };

export async function callerOf(ctx: QueryCtx | MutationCtx): Promise<Caller | null> {
  const user = await getCurrentUser(ctx);
  return user ? { user, agent: await agentClientOf(ctx) } : null;
}

export const mayDecide = (c: Caller) => c.agent === null && mayEdit(c.user);
