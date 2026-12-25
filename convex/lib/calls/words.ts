/** Who may be given the words of a recorded call. An agent (/mcp, the CLI, Ask Canon) reads on the AI plan of the person it acts for, so it is held to `readableOnPlanOf` where that person, reading the screen themselves, is not. */
import type { ActionCtx, MutationCtx, QueryCtx } from "../../_generated/server";
import { agentClientOf } from "../../lib";
import { readableOnPlanOf } from "./broughtIn";

type Held = Parameters<typeof readableOnPlanOf>[0];

/** Whether a call's words may be handed to whoever is asking, as `userId`. One that is not loaded is not handed to an agent. */
export async function handedTo(ctx: QueryCtx | MutationCtx | ActionCtx, userId: string): Promise<(call: Held | null | undefined) => boolean> {
  const agent = await agentClientOf(ctx) !== null;
  return (call) => !agent || (call != null && readableOnPlanOf(call, userId));
}
