import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { memberInOrg } from "../lib";
import { accessFor } from "../permissions";
import { may, refuseLockedWrite, refuseNarrowed, type Access } from "./access";
import { can, refusal } from "./capabilities";
import { cellDomain } from "./objects/csvImport";

export async function requireImportAccess(ctx: QueryCtx, scope: { orgId: Id<"organizations">; userId: Id<"users"> }) {
  const actor = await memberInOrg(ctx, scope.userId, scope.orgId);
  if (!actor || !can(actor, "imports.run")) throw new ConvexError(refusal("imports.run"));
  const access = await accessFor(ctx, actor);
  refuseNarrowed(access, "a CSV import");
  return { actor, access };
}

export function importWriteError(access: Access, object: string, op: "create" | "edit", fields: Iterable<string>): string | null {
  if (!may(access, object, op)) return `Your role cannot ${op} ${object} records`;
  try {
    refuseLockedWrite(access, object, fields);
    return null;
  } catch (error) {
    if (error instanceof ConvexError) return error.message;
    throw error;
  }
}

export function autoCompanyError(access: Access, cell: string): string | null {
  return importWriteError(access, "account", "create", cellDomain(cell) ? ["name", "domain"] : ["name"]);
}
