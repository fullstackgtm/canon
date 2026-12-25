"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { SIGNATURE_MAX } from "../../../convex/lib/email/compose";
import { useViewerTask } from "@/components/shell/use-viewer-task";

const link = "text-xs underline underline-offset-2 hover:no-underline disabled:opacity-50";

/**
 * The sign-off that goes under every message written in Canon from this mailbox (emailAccounts.setSignature), as it
 * will be sent, and where to change it. `editing` is the box's, which sends nothing while a change isn't saved.
 */
export function EmailSignature({ account, editing, onEditing }: { account: { _id: Id<"emailAccounts">; address: string; signature: string | null }; editing: boolean; onEditing: (editing: boolean) => void }) {
  const { busy, run } = useViewerTask();
  const [text, setText] = useState("");
  const edit = () => { setText(account.signature ?? ""); onEditing(true); };
  const save = () => void run((client) => client.mutation(api.emailAccounts.setSignature, { accountId: account._id, signature: text }), () => { onEditing(false); });
  if (editing) {
    return (
      <div className="space-y-2 border border-border p-2" data-testid="email-signature-edit">
        <textarea aria-label="Your signature" autoFocus rows={4} maxLength={SIGNATURE_MAX} value={text} onChange={(e) => setText(e.target.value)} placeholder={"Your name\nYour role, your company\nYour phone"}
          className="w-full border border-input bg-background px-2 py-1.5 text-sm" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">Goes under every message you write in Canon from {account.address}.</span>
          <span className="flex gap-3">
            <button type="button" className={link} disabled={busy} onClick={() => onEditing(false)}>Cancel</button>
            <button type="button" className={link} disabled={busy} onClick={save}>{busy && <Loader2 className="mr-1 inline h-3 w-3 animate-spin" />}Save signature</button>
          </span>
        </div>
      </div>
    );
  }
  if (!account.signature) return <button type="button" className={link} onClick={edit}>Add your signature</button>;
  return (
    <div className="flex items-start justify-between gap-3 border border-dashed border-border px-2 py-1.5" data-testid="email-signature">
      <p className="min-w-0 whitespace-pre-wrap break-words text-sm text-muted-foreground">{account.signature}</p>
      <button type="button" className={link} onClick={edit} aria-label="Change your signature">Change</button>
    </div>
  );
}
