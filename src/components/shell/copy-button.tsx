"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/clipboard";
import { viewerToast } from "@/lib/viewer-toast";
import { useViewerSession } from "./viewer-session";

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const session = useViewerSession();
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-7 gap-1.5 px-2 text-xs"
      onClick={() =>
        void session.run(
          (client) => client.step(() => copyText(text, { success: null, failure: null })),
          (ok) => {
            if (!ok) { void viewerToast(session).error("Couldn't copy. Select the text and copy it by hand."); return; }
            setCopied(true);
            setTimeout(() => { if (session.isActive()) setCopied(false); }, 1500);
          },
          () => { void viewerToast(session).error("Couldn't copy the prompt."); },
        )
      }
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      {copied ? "Copied" : label}
    </Button>
  );
}
