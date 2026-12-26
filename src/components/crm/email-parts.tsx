/** Pieces of an email's box and rows that more than one of them draws. It imports none of them. */
import { X } from "lucide-react";

/** What they wrote, each question over its answer. */
export function Words({ said }: { said: { words: ReadonlyArray<{ label: string; value: string }> } }) {
  if (!said.words.length) return null;
  return (
    <blockquote className="max-h-64 space-y-2 overflow-y-auto border-l-2 border-border pl-3">
      {said.words.map(({ label, value }, i) => (
        <div key={i}><p className="text-xs text-muted-foreground">{label}</p><p className="whitespace-pre-wrap break-words">{value}</p></div>
      ))}
    </blockquote>
  );
}

/** The people an email in the box goes to in copy, each to take out. `nameOf`: what else to call an address. */
export function CopyList({ cc, nameOf, onOut }: { cc: readonly string[]; nameOf: (address: string) => string | undefined; onOut: (address: string) => void }) {
  return !cc.length ? null : (
    <ul className="flex flex-wrap gap-1" aria-label="In copy">
      {cc.map((address) => (
        <li key={address} className="inline-flex max-w-full items-center gap-1 border border-border px-2 py-0.5 text-xs">
          <span className="min-w-0 break-all" title={nameOf(address)}>{address}</span>
          <button type="button" aria-label={`Take ${address} out of copy`} onClick={() => onOut(address)} className="p-1 text-muted-foreground hover:text-foreground"><X className="h-3 w-3" /></button>
        </li>
      ))}
    </ul>
  );
}
