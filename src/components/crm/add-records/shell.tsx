"use client";

/** The frame every Add screen shares: a title, a body that scrolls, and one main button that stays in view. */
import { useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { ChevronLeft, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export const pad = "px-5 pb-5";
export const heading = "mt-6 mb-1 text-sm font-medium";
export const quiet = "text-sm text-muted-foreground";
export const field = "w-full border border-border bg-card px-3 py-2.5 text-base outline-none focus:border-primary sm:py-2 sm:text-sm";
export const textLink = "inline-flex min-h-11 items-center text-sm font-medium whitespace-nowrap text-primary underline-offset-2 hover:underline sm:min-h-8";
export const choice = "inline-flex min-h-10 items-center border border-border bg-background px-3 text-sm hover:border-primary sm:min-h-8 sm:px-2.5";

/** How long the notice of an added record stays: it holds the only link to the record. */
export const NOTICE_MS = 10_000;

const icon = "grid size-11 shrink-0 place-items-center text-muted-foreground hover:text-foreground";

/** The box takes focus where there is a mouse. A touch screen's keyboard would cover half the dialog, so there the title does. */
export function focusScreen() {
  const dialog = document.querySelector<HTMLElement>("[data-add-screen]");
  const box = window.matchMedia("(pointer: fine)").matches ? dialog?.querySelector<HTMLElement>("[data-add-box]") : null;
  (box ?? dialog?.querySelector<HTMLElement>("[data-slot=dialog-title]"))?.focus();
}

/** The dialog around a screen: the whole window on a phone. `purpose` says what it is for, to a reader who can't see it. */
export function ScreenDialog({ open, onOpenChange, purpose, children }: { open: boolean; onOpenChange: (open: boolean) => void; purpose: string; children: ReactNode }) {
  const inset = useKeyboardInset();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} data-add-screen
        style={{ "--keyboard": `${inset}px` } as CSSProperties}
        onOpenAutoFocus={(event) => { focusScreen(); event.preventDefault(); }}
        className="top-0 left-0 flex h-dvh max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden border-0 p-0 pb-(--keyboard) sm:top-[10vh] sm:left-[50%] sm:h-auto sm:max-h-[80vh] sm:max-w-xl sm:translate-x-[-50%] sm:border sm:pb-0">
        <DialogDescription className="sr-only">{purpose}</DialogDescription>
        {children}
      </DialogContent>
    </Dialog>
  );
}

export function Head({ title, onBack }: { title: string; onBack?: () => void }) {
  return (
    <div className={cn("flex items-center gap-1 pt-2 pr-2 pb-1", onBack ? "pl-1.5" : "pl-5")}>
      {onBack && <button type="button" className={icon} aria-label="Back" onClick={onBack}><ChevronLeft className="size-5" /></button>}
      <DialogTitle tabIndex={-1} className="min-w-0 flex-1 truncate font-display text-xl leading-normal outline-none">{title}</DialogTitle>
      <DialogClose className={icon} aria-label="Close"><X className="size-4.5" /></DialogClose>
    </div>
  );
}

/** The screen's main button. Without `onClick` it submits the form it is in. */
export function Foot({ label, note, error, busy, disabled, onClick }: {
  label: string; note?: ReactNode; error?: string; busy?: boolean; disabled?: boolean; onClick?: () => void;
}) {
  return (
    <div className="sticky bottom-0 z-10 mt-auto border-t border-border bg-background px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      {error && <p role="alert" className="mb-2 text-sm text-destructive">{error}</p>}
      <div className="flex flex-col gap-2 sm:flex-row-reverse sm:items-center sm:justify-between sm:gap-4">
        <Button type={onClick ? "button" : "submit"} data-go onClick={onClick} disabled={busy || disabled} className="h-12 min-w-0 shrink text-base sm:h-9 sm:text-sm">
          {busy && <Loader2 className="animate-spin" />}<span className="truncate">{label}</span>
        </Button>
        {note && <p className="text-center text-sm text-muted-foreground sm:text-left sm:text-xs">{note}</p>}
      </div>
    </div>
  );
}

const subscribe = (changed: () => void) => {
  const view = window.visualViewport;
  view?.addEventListener("resize", changed);
  view?.addEventListener("scroll", changed);
  return () => {
    view?.removeEventListener("resize", changed);
    view?.removeEventListener("scroll", changed);
  };
};

/** Pixels an on-screen keyboard covers at the bottom. A pinch zoom also shrinks the visual viewport, so it reads as none. */
function useKeyboardInset(): number {
  return useSyncExternalStore(subscribe, () => {
    const view = window.visualViewport;
    if (!view || view.scale !== 1) return 0;
    const covered = Math.round(window.innerHeight - view.height - view.offsetTop);
    return covered > 100 ? covered : 0;
  }, () => 0);
}
