"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useOrigin } from "@/hooks/use-origin";
import { copyText } from "@/lib/clipboard";
import { viewerToast } from "@/lib/viewer-toast";

export function useCopyText() {
  const session = useViewerSession();
  return (text: string, success = "Copied", failure = "Couldn't copy. Select the text and copy it by hand.") => {
    void session.run((client) => client.step(() => copyText(text, { success: null, failure: null })), (copied) => {
      if (copied) void viewerToast(session).success(success);
      else void viewerToast(session).error(failure);
    }, () => { void viewerToast(session).error(failure); });
  };
}

const btn = "inline-flex items-center gap-1 whitespace-nowrap border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";

/** The address of a page strangers can open, in full once the browser knows its origin, with Copy and Open. */
export function PublicLink({ path }: { path: string }) {
  const copy = useCopyText();
  const origin = useOrigin();
  const url = `${origin}${path}`;
  return (
    <p className="flex flex-wrap items-center gap-2"><code className="min-w-0 break-all">{url}</code>
      <button type="button" className={btn} onClick={() => copy(origin ? url : `${window.location.origin}${path}`)}>Copy link</button>
      <a className={btn} href={path} target="_blank" rel="noreferrer">Open</a></p>
  );
}
