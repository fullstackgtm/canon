"use client";

import { useEffect } from "react";
import Link from "next/link";
import { api } from "../../../convex/_generated/api";
import { useIntegrationAvailable } from "@/components/integration-gate";
import { Switch } from "@/components/ui/switch";
import { useOutboundAvailable } from "@/hooks/use-outbound-available";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { cn, getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { useViewerSession } from "./viewer-session";
import { useViewerSnapshot } from "./viewer-snapshot";

/** How the reader's own notices reach them by email on their own install (convex/outbound.ts noticeEmail). Nothing on the hosted app. */
export function useNoticeEmail() {
  const own = useIntegrationAvailable("ownMailbox");
  return useOptionalQuery(api.outbound.noticeEmail, own ? {} : "skip") ?? null;
}

/** In place of a choice about emails that can't be sent: why, and the way to change it. */
export function NoEmailYet({ about, className }: { /** What would come, as in "Canon can't email you ...". */ about: string; className?: string }) {
  const email = useNoticeEmail();
  const { mine } = useViewerSnapshot();
  if (!email || email.through !== null || mine.preview) return null;
  const link = (words: string) => <Link className="underline" href="/dashboard/integrations/gmail">{words}</Link>;
  const { fix } = email;
  // An admin has to act: the reason says which, and what they do.
  if (fix === "app" || fix === "admin" || fix === "blocked") return (
    <p className={cn("text-xs text-muted-foreground", className)}>
      At the moment, Canon can&apos;t email you {about}. {email.reason}{fix === "app" && <> {link("Enter a new secret")}.</>}
    </p>
  );
  return (
    <p className={cn("text-xs text-muted-foreground", className)}>
      Canon can&apos;t email you {about} {email.fix === "link" ? <>yet. {link("Link your mailbox")} and it sends them to you from there.</>
        : email.fix === "relink" ? <>now, because {email.address} no longer lets it in. {link("Link it again")}.</>
          : <>yet, because this install has no way to send email. Whoever runs it can set one up.</>}
    </p>
  );
}

/** The choice about the morning email's part about Home, at the end of Home. That email links here. */
export function MorningEmail() {
  const available = useOutboundAvailable();
  const choice = useOptionalQuery(api.homeMorning.emailChoice, available ? {} : "skip");
  const loaded = Boolean(choice);
  useEffect(() => {
    if (loaded && window.location.hash === "#morning-email") document.getElementById("morning-email")?.scrollIntoView();
  }, [loaded]);
  return (
    <div id="morning-email" className="scroll-mt-4">
      <EmailSwitch choice={choice} about="in the morning what waits here" often=", less often while I don't open Canon" label="Email me on workday mornings what waits for me here" />
    </div>
  );
}

/** One of Canon's own emails, on or off for the reader: a part of the morning one (convex/overnightEmail.ts), or the one about enquiries. `choice`: null where there is none to make. */
export function EmailSwitch({ choice, label, about, often = ", at most once a day", className }: { choice: { moduleId: string; on: boolean } | null | undefined; label: string; about: string; often?: string; className?: string }) {
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  const email = useNoticeEmail();
  if (email?.through === null) return <NoEmailYet about={about} className={className} />;
  if (!choice) return null;
  return (
    <label className={cn("flex items-center gap-3 text-xs text-muted-foreground", className)}>
      <Switch checked={choice.on} disabled={!!mine.preview} aria-label={label} onCheckedChange={(on) => {
        if (mine.preview) return;
        void session.run(
          (client) => client.mutation(api.outbound.setEmailChoice, { moduleId: choice.moduleId, mode: on ? "digest" : "off" }),
          () => {},
          (cause) => { void viewerToast(session).error(getErrorMessage(cause)); },
        );
      }} />
      <span className="min-w-0 break-words">{label}{often}{email && `, through your own mailbox ${email.through}`}</span>
    </label>
  );
}
