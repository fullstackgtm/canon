"use client";

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { RecordBoundary } from "./record-boundary";
import { RecordOnDemand } from "./record-on-demand";
import type { InDialog } from "./record-parts";

/** A record over the page it was opened from. Escape, a click outside or the back button closes it. */
export function RecordDialog({ object, id, onClose, onSaved }: { object: string; id: string; onClose: () => void } & InDialog) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        aria-describedby={undefined}
        className="record-dialog rounded-none max-h-[90dvh] gap-0 overflow-hidden p-0 sm:max-w-5xl"
        // Escape in a field being edited cancels that edit only; the field handles it.
        onEscapeKeyDown={(e) => { if (document.activeElement?.closest("[data-field-editor]")) e.preventDefault(); }}
      >
        <DialogTitle className="sr-only">Record</DialogTitle>
        <RecordBoundary onClose={onClose}>
          <div className="record-dialog-body"><RecordOnDemand object={object} id={id} inDialog={{ onSaved }} /></div>
        </RecordBoundary>
      </DialogContent>
    </Dialog>
  );
}
