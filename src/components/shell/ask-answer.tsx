"use client";

import { Fragment, type ReactNode } from "react";
import Link from "next/link";
import type { AskSource } from "@/lib/ask-canon-threads";

const RECORD_LINK = /^\/dashboard\/records\/[^/]+\/[^/?#]+$/;

/** Bold and record links only: the server already dropped every other link. */
function inline(text: string, links: ReadonlySet<string>): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*/g;
  let last = 0;
  let key = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[3] !== undefined) out.push(<strong key={key++}>{m[3]}</strong>);
    else if (links.has(m[2])) {
      out.push(
        <Link key={key++} href={m[2]} className="underline underline-offset-2 hover:text-primary">
          {m[1]}
        </Link>,
      );
    } else out.push(m[1]);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Answer({ text, sources = [] }: { text: string; sources?: readonly AskSource[] }) {
  const records = sources.filter(s => RECORD_LINK.test(s.href));
  const links = new Set(records.map(s => s.href));
  const blocks: Array<{ list: boolean; lines: string[] }> = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const item = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
    const list = Boolean(item);
    const last = blocks[blocks.length - 1];
    if (last && last.list === list) last.lines.push(item ? item[1] : line);
    else blocks.push({ list, lines: [item ? item[1] : line] });
  }
  return (
    <div className="space-y-2">
      {blocks.map((b, i) =>
        b.list ? (
          <ul key={i} className="list-disc space-y-1 pl-5">
            {b.lines.map((l, j) => <li key={j}>{inline(l, links)}</li>)}
          </ul>
        ) : (
          <p key={i}>
            {b.lines.map((l, j) => <Fragment key={j}>{j > 0 && <br />}{inline(l, links)}</Fragment>)}
          </p>
        ),
      )}
      {records.length > 0 && (
        <div aria-label="Sources" className="flex flex-wrap gap-1.5">
          {records.map(s => (
            <Link key={s.href} href={s.href} className="max-w-full truncate border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground">
              {s.object} · {s.title}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
