export function viewAccessible(view: { orgId: string; visibility: "workspace" | "public"; revokedAt?: number } | null, orgId?: string, orgDeleted = false): boolean {
  return !!view && !orgDeleted && view.revokedAt === undefined && (view.visibility === "public" || view.orgId === orgId);
}
