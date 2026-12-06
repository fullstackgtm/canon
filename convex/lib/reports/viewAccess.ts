export function viewAccessible(view: { orgId: string; visibility: "workspace" | "public"; revokedAt?: number } | null, orgId?: string): boolean {
  return !!view && view.revokedAt === undefined && (view.visibility === "public" || view.orgId === orgId);
}
