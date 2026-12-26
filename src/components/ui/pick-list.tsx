"use client";

/** What every list of rows to tick shares: the box over it that ticks what is on screen, and the way to the rest. */
import type { ReactNode } from "react";

/** How many rows a list to pick from draws at a time. */
export const PICK_PAGE = 40;

/** `onScreen`: the rows drawn. Only those are ticked or cleared, never one behind a filter or "Show more". `count`: how many are ticked in all. */
export function PickBar({ onScreen, picked, count, label, disabled, onPick, className, children }: {
  onScreen: readonly string[]; picked: ReadonlySet<string>; count: number; label: string; disabled?: boolean; onPick: (next: Set<string>) => void; className?: string; children?: ReactNode;
}) {
  const all = onScreen.length > 0 && onScreen.every((id) => picked.has(id));
  return (
    <div className={`flex flex-wrap items-center gap-2 border-b border-border bg-muted/30 px-4 py-2 text-sm ${className ?? ""}`}>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={all} disabled={disabled || !onScreen.length} aria-label={label}
          onChange={() => onPick(new Set(all ? [...picked].filter((id) => !onScreen.includes(id)) : [...picked, ...onScreen]))} />
        {count ? `${count} selected` : `Select all ${onScreen.length}`}
      </label>
      <span className="flex-1" />
      {children}
    </div>
  );
}

export function ShowMore({ hidden, onMore }: { hidden: number; onMore: () => void }) {
  return hidden > 0 && (
    <button type="button" onClick={onMore} className="w-full border-t border-border px-4 py-2 text-sm text-muted-foreground hover:bg-muted/50">
      Show {Math.min(PICK_PAGE, hidden)} more ({hidden} not shown)
    </button>
  );
}
