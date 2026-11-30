import type { AnchorHTMLAttributes, ReactNode } from "react";
import { safeHttpUrl } from "@/lib/safeUrl";

/**
 * A link to an outside web address that came from data (a CRM field, an import, a research source). It opens in a new
 * tab only when the address is plain http or https; anything else (`javascript:`, `data:`, junk) renders `fallback`.
 */
export function SafeExternalLink({ href, fallback = null, children, ...props }: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "target" | "rel"> & { href: unknown; fallback?: ReactNode }) {
  const safe = safeHttpUrl(href);
  if (!safe) return <>{fallback}</>;
  return <a {...props} href={safe} target="_blank" rel="noreferrer noopener">{children}</a>;
}
