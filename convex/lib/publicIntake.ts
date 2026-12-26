/** Whether strangers may reach what this deployment's members publish: website forms and booking links. */
import { isDevAuthBypassEnabled } from "../lib";
import { isSelfHost } from "./integrationsAvailable";

export const formsEnabled = () => process.env.INBOUND_FORMS === "on" || isDevAuthBypassEnabled();

/**
 * What still keeps them out: the switch, or on a person's own install the header that names a visitor's address. The app
 * itself checks the header on every request (src/lib/formHttp.ts); a person's own install gives both halves one environment.
 */
export const intakeMissing = (): "switch" | "address" | null =>
  !formsEnabled() ? "switch" : !isSelfHost() || process.env.CANON_CLIENT_IP_HEADER?.trim() ? null : "address";
