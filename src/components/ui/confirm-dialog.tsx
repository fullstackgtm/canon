"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSession } from "@/components/shell/viewer-session";
import type { ViewerClient } from "@/lib/viewer-session";
import { cn } from "@/lib/utils";

const btn = "inline-flex items-center gap-1 whitespace-nowrap border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";

/**
 * Canon's confirm: a dialog that asks before an action runs (never window.confirm, which blocks the tab). `onConfirm`
 * runs on the confirm button; the dialog closes once it succeeds. By default, a failure shows as a toast and leaves the dialog
 * open, so the person can try again or cancel. A destructive confirm opens with Cancel focused, so Enter never
 * deletes by accident.
 */
export function ConfirmDialog({ title, description, confirmLabel, cancelLabel = "Cancel", destructive, onConfirm, onSuccess, onError, onClose }: {
  title: string; description?: string; confirmLabel?: string; cancelLabel?: string; destructive?: boolean;
  onConfirm: (client: ViewerClient) => Promise<unknown> | void;
  onSuccess?: () => void;
  onError?: (cause: unknown) => undefined;
  onClose: () => void;
}) {
  const { busy, run } = useViewerTask();
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="rounded-none sm:max-w-md">
        <DialogTitle className="text-base">{title}</DialogTitle>
        {description ? <DialogDescription className="text-xs">{description}</DialogDescription> : <DialogDescription className="sr-only">{title}</DialogDescription>}
        <div className="flex justify-end gap-2">
          <button type="button" className={btn} autoFocus={destructive} data-autofocus={destructive ? "" : undefined} disabled={busy} onClick={onClose}>{cancelLabel}</button>
          <button type="button" autoFocus={!destructive} data-autofocus={!destructive ? "" : undefined} disabled={busy}
            className={cn(btn, destructive ? "border-destructive bg-destructive text-white hover:bg-destructive/90" : "border-foreground bg-foreground text-background hover:bg-foreground/90")}
            onClick={() => void run(
              async (client) => onConfirm(client),
              () => { onSuccess?.(); onClose(); },
              onError,
            )}>{confirmLabel ?? title}</button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export type ConfirmAsk = { title: string; description?: string; confirmLabel?: string; cancelLabel?: string; destructive?: boolean };

/**
 * Canon's confirm as an awaitable question, in place of window.confirm: render `dialog` once in the component, then
 * `if (!(await confirm({ title }))) return;`. It resolves true on the confirm button, false on Cancel or Escape.
 */
export function useConfirm(): [ReactNode, (ask: ConfirmAsk) => Promise<boolean>] {
  const session = useViewerSession();
  const [pending, setPending] = useState<ConfirmAsk | null>(null);
  const resolverRef = useRef<((ok: boolean) => void) | null>(null);
  const settle = useCallback((ok: boolean) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setPending(null);
    resolve?.(ok && session.isActive());
  }, [session]);
  useEffect(() => () => {
    resolverRef.current?.(false);
    resolverRef.current = null;
  }, []);
  const confirm = useCallback((ask: ConfirmAsk) => new Promise<boolean>((resolve) => {
    if (!session.isActive()) { resolve(false); return; }
    resolverRef.current?.(false);
    resolverRef.current = resolve;
    setPending(ask);
  }), [session]);
  const dialog = pending ? (
    <ConfirmDialog title={pending.title} description={pending.description} confirmLabel={pending.confirmLabel} cancelLabel={pending.cancelLabel} destructive={pending.destructive}
      onConfirm={() => settle(true)} onClose={() => settle(false)} />
  ) : null;
  return [dialog, confirm];
}

/**
 * A dialog that asks for a short reason before an action (rejecting a request): in place of window.prompt. `onSubmit`
 * gets the trimmed text; the dialog stays open on a failure, and closes once it succeeds.
 */
export function ReasonDialog({ title, label, placeholder, confirmLabel, destructive, required, onSubmit, onClose }: {
  title: string; label: string; placeholder?: string; confirmLabel?: string; destructive?: boolean; required?: boolean;
  onSubmit: (reason: string) => Promise<void> | void; onClose: () => void;
}) {
  const { busy, run } = useViewerTask();
  const [reason, setReason] = useState("");
  const missing = required && !reason.trim();
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="rounded-none sm:max-w-md">
        <DialogTitle className="text-base">{title}</DialogTitle>
        <DialogDescription className="sr-only">{label}</DialogDescription>
        <form className="space-y-3" onSubmit={(e) => {
          e.preventDefault();
          if (missing) return;
          void run(
            (client) => client.step(async () => onSubmit(reason.trim())),
            () => { onClose(); },
          );
        }}>
          <label className="block space-y-1 text-xs">
            <span className="font-medium">{label}</span>
            <textarea autoFocus rows={3} maxLength={500} value={reason} placeholder={placeholder} onChange={(e) => setReason(e.target.value)}
              className="block w-full border border-border bg-background px-2 py-1.5 text-sm" />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" className={btn} disabled={busy} onClick={onClose}>Cancel</button>
            <button type="submit" disabled={busy || missing}
              className={cn(btn, destructive ? "border-destructive bg-destructive text-white hover:bg-destructive/90" : "border-foreground bg-foreground text-background hover:bg-foreground/90")}>{confirmLabel ?? title}</button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
