import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { memberInOrg } from "../lib";
import { accessAs, accessFor } from "../permissions";
import { may, narrowsReads, refuseLockedWrite, refuseNarrowed, type Access } from "./access";
import { can, refusal } from "./capabilities";
import { cellDomain } from "./objects/csvImport";
import { importOf } from "./csvImportJob";

export async function requireImportAccess(ctx: QueryCtx, scope: { orgId: Id<"organizations">; userId: Id<"users"> }, what = "a CSV import", as: "caller" | "principal" = "caller") {
  const actor = await memberInOrg(ctx, scope.userId, scope.orgId);
  if (!actor || !can(actor, "imports.run")) throw new ConvexError(refusal("imports.run"));
  // memberInOrg already resolved the current principal and role. A background
  // page uses that role directly, independent of the admin's interactive preview.
  const access = as === "principal" ? await accessAs(ctx, scope.orgId, scope.userId, actor.role) : await accessFor(ctx, actor);
  refuseNarrowed(access, what);
  return { actor, access };
}

export function canImportDeals(actor: { role: string; capabilities?: readonly string[] }, access: Access) {
  return can(actor, "deals.write") && (may(access, "deal", "create") || may(access, "deal", "edit"));
}

function mayImport(actor: { role: string; capabilities?: readonly string[] }, access: Access, object?: string) {
  return can(actor, "imports.run") && !access.preview && !narrowsReads(access) && (object !== "deal" || canImportDeals(actor, access));
}

const ADMINS_NAMED = 3;
async function adminNames(ctx: QueryCtx, orgId: Id<"organizations">): Promise<string[]> {
  const names: string[] = [];
  for await (const admin of ctx.db.query("users").withIndex("by_orgId_role", (q) => q.eq("orgId", orgId).eq("role", "admin"))) {
    if (admin.isActive !== false && admin.name) names.push(admin.name);
    if (names.length === ADMINS_NAMED) break;
  }
  return names;
}

export async function importPermissions(ctx: QueryCtx, user: Doc<"users"> | null, object?: string) {
  if (!user || !mayImport(user, await accessFor(ctx, user), object)) return null;
  const canCreateFields = can(user, "dataModel.edit");
  return {
    canAddMembers: can(user, "members.manage"), canEditPipeline: can(user, "pipelines.edit"), canCreateFields,
    /** Who to ask, for a member who can't add a field: only admins can. */
    fieldAdmins: canCreateFields ? [] : await adminNames(ctx, user.orgId),
  };
}

/** Which imports' details and errors this member may read: they quote the file's rows, so they need the right to import it. */
export async function importReader(ctx: QueryCtx, user: Doc<"users"> | null): Promise<(job: Doc<"backgroundJobs">) => boolean> {
  if (!user) return () => false;
  const access = await accessFor(ctx, user);
  return (job) => mayImport(user, access, importOf(job)?.object);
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
