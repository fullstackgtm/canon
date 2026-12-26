/**
 * RFC 9728 OAuth 2.0 Protected Resource Metadata endpoint.
 *
 * On canoncrm.com we intentionally do NOT serve /.well-known/openid-configuration or
 * /.well-known/oauth-authorization-server on this domain — Clerk is the
 * issuer and serves those on the issuer domain; this document points at it
 * via `authorization_servers`.
 */
import { discovery, ownResourceMetadata, protectedResourceMetadata } from "../_lib.ts";

// The published image is built before anyone knows its address.
export const dynamic = "force-dynamic";

export function GET() {
  return discovery(ownResourceMetadata, protectedResourceMetadata);
}
