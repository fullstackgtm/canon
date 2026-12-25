"use client";

import { useRouter } from "next/navigation";
import Link from "next/link";
import { Inbox } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { turnOnInbound } from "@/lib/module-operations";
import { useOptionalQuery } from "@/lib/use-optional-query";

const FORMS_HREF = "/dashboard/m/inbound/forms";
const GUIDE_HREF = "https://github.com/fullstackgtm/canon/blob/main/docs/self-hosting.md#website-forms";

/** What keeps this deployment from taking an answer from a stranger (convex/enquiries.ts setup), said to the admin who makes a form. */
export function FormsNotOpen() {
  const setup = useOptionalQuery(api.enquiries.setup, {});
  if (!setup?.missing) return null;
  return (
    <div role="status" className="max-w-[72ch] space-y-1 border-l-2 border-amber-600 bg-amber-50 px-4 py-3 text-sm text-amber-950 dark:bg-amber-950/30 dark:text-amber-100">
      {!setup.selfHost ? <p>Website forms aren’t open on canoncrm.com yet. You can write one now, but its link won’t work until they are.</p> : <>
        <p className="font-medium">This install doesn’t take form answers yet, so a form’s link shows “not found”.</p>
        {setup.missing === "switch" && <p>Set <code>INBOUND_FORMS=on</code>, and <code>CANON_CLIENT_IP_HEADER</code> to the header your reverse proxy puts a visitor’s address in, such as <code>x-forwarded-for</code>. Then restart Canon.</p>}
        {setup.missing === "address" && <p>Set <code>CANON_CLIENT_IP_HEADER</code> to the header your reverse proxy puts a visitor’s address in, such as <code>x-forwarded-for</code>, and restart Canon. Without it one script could use up the form for everyone.</p>}
        <p><a className="underline" href={GUIDE_HREF} target="_blank" rel="noreferrer">How to turn website forms on</a></p>
      </>}
    </div>
  );
}

/** Home's way to a first form: turns Inbound on, then opens Forms. Gone once a form is published, and where forms can't be opened. */
export function WebsiteFormGoal() {
  const router = useRouter();
  const setup = useOptionalQuery(api.enquiries.setup, {});
  const { busy, run } = useViewerTask();
  if (!setup || setup.published || (setup.missing && !setup.selfHost)) return null;
  const line = "flex w-full items-center gap-3 py-3 text-left text-sm hover:underline disabled:opacity-50";
  const label = <><Inbox className="size-4" />Get enquiries from your website</>;
  if (setup.module === "on") return <Link href={FORMS_HREF} className={line}>{label}<span className="ml-auto text-xs text-muted-foreground">Inbound</span></Link>;
  return <button type="button" disabled={busy} className={line} onClick={() => void run((client) => turnOnInbound(client, setup), () => { router.push(FORMS_HREF); })}>{label}<span className="ml-auto text-xs text-muted-foreground">Turns on Inbound</span></button>;
}
