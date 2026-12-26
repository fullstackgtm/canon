"use client";

import { INSTALL_GUIDE } from "../../convex/lib/installGuide";
import { opensOnlyHere } from "@/lib/localLinks";
import { useOrigin } from "@/hooks/use-origin";

const SELFHOST = process.env.NEXT_PUBLIC_CANON_SELFHOST === "true";

/** Beside a link someone is about to share from an install of their own at localhost: it opens nowhere else, and what changes that. */
export function OnlyThisComputer() {
  const origin = useOrigin();
  if (!SELFHOST || !origin || !opensOnlyHere(new URL(origin).hostname)) return null;
  return (
    <div role="note" className="min-w-0 space-y-2 border border-border bg-muted p-3 text-sm">
      <p><strong className="font-medium">This link opens only on this computer.</strong> Canon’s address here is {origin}, which no other device can reach.</p>
      <p>To let people in from their own devices, give Canon a domain you own. Run this in the folder Canon was installed in, then make the link again:</p>
      <code className="block break-all bg-background px-2 py-1 font-mono text-xs">sh scripts/selfhost/address.sh crm.example.com</code>
      <p><a className="underline" href={`${INSTALL_GUIDE}#open-canon-to-a-teammate-or-your-phone`} target="_blank" rel="noreferrer">What you need, and what to do on a laptop</a></p>
    </div>
  );
}
