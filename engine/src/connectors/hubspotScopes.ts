/**
 * The HubSpot scopes a connection needs, and what each lets Canon read. The connect screen shows this list and the
 * check on connect uses it, so the two can't differ. Pure: the screen imports it, so nothing Node-only.
 */

/** The read scopes a HubSpot sync needs: it reads owners, then companies, contacts and deals. */
export const HUBSPOT_SYNC_SCOPES = [
  "crm.objects.owners.read",
  "crm.objects.companies.read",
  "crm.objects.contacts.read",
  "crm.objects.deals.read",
];

/** Without one of these the sync works, and what the scope covers is left out. */
export const HUBSPOT_OPTIONAL_SCOPES = [
  { scope: "sales-email-read", adds: "the emails logged on your records" },
  { scope: "files.read", adds: "the names and links of files attached to notes" },
  { scope: "files.ui_hidden.read", adds: "the same for files hidden from HubSpot's file manager, as attachments can be" },
];

/** What Canon writes to HubSpot, once an admin turned that on, needs one of these. */
export const HUBSPOT_WRITE_SCOPES = {
  deal: { scope: "crm.objects.deals.write", lets: "change deals" },
  entry: { scope: "crm.objects.contacts.write", lets: "add calls, notes and meetings" },
} as const;

/** Whether a connection may read files: `files` is the older scope, which HubSpot sign-in still asks for. */
export const readsHubspotFiles = (scopes: readonly string[] | undefined) => Boolean(scopes?.some((scope) => scope === "files" || scope === "files.read"));

/** Why a key with these scopes can't run the sync, naming every missing scope; null when it can. */
export function missingHubspotScopes(granted: readonly string[]): string | null {
  const missing = HUBSPOT_SYNC_SCOPES.filter((scope) => !granted.includes(scope));
  if (missing.length === 0) return null;
  // HubSpot lists the users scopes next to owners, and they don't cover it.
  const usersNotOwners =
    missing.includes("crm.objects.owners.read") && granted.some((scope) => scope.startsWith("crm.objects.users."))
      ? " (owners is separate from the crm.objects.users scopes it has)"
      : "";
  return `This HubSpot key is missing ${missing.join(", ")}${usersNotOwners}: choose Edit on the key in HubSpot, add ${missing.length > 1 ? "them" : "it"}, then connect again.`;
}
