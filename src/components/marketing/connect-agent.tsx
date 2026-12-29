"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { ConnectAgent } from "@/components/shell/connect-agent";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/clipboard";

/** The dashboard's copy button belongs to a signed-in session (shell/copy-button.tsx). A visitor has none. */
function PublicCopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 px-2 text-xs"
      onClick={async () => {
        if (!(await copyText(text, { success: null }))) return;
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}>
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      {copied ? "Copied" : label}
    </Button>
  );
}

export function PublicConnectAgent() {
  return <ConnectAgent Copy={PublicCopyButton} />;
}
