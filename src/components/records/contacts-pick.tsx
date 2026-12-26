"use client";

/** The people in an address book, to pick the ones someone sells to. Nothing has left the browser yet. */
import { useMemo, useState } from "react";
import { PickBar, PICK_PAGE, ShowMore } from "@/components/ui/pick-list";
import type { ContactsFile } from "@/lib/contacts-file";
import { count, plural } from "@/lib/plural";

/** As someone types it: "asa" finds Åsa. */
const plain = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Each contact's place in the file is its id here. */
export const pickedOf = ({ contacts }: ContactsFile, picked: ReadonlySet<string>) => contacts.filter((_, i) => picked.has(String(i)));

export function ContactsPick({ book, fileName, picked, disabled, mayAddFields, onPick }: { book: ContactsFile; fileName: string; picked: ReadonlySet<string>; disabled: boolean; mayAddFields: boolean; onPick: (next: Set<string>) => void }) {
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(PICK_PAGE);
  const all = useMemo(() => book.contacts.map((c, i) => ({
    ...c, id: String(i), atWork: i < book.atWork,
    text: plain([c.name, c.company, c.title, ...c.emails, ...c.phones, ...c.phones.map((p) => p.replace(/\D/g, ""))].join("\n")),
  })), [book]);
  const words = plain(search).split(/\s+/).filter(Boolean);
  const found = all.filter((c) => words.every((w) => c.text.includes(w)));
  const page = found.slice(0, shown);
  const toggle = (id: string) => { const next = new Set(picked); if (!next.delete(id)) next.add(id); onPick(next); };
  const parts = [
    { title: "With a company or work address", rows: page.filter((c) => c.atWork) },
    { title: "Everyone else", rows: page.filter((c) => !c.atWork) },
  ].filter((p) => p.rows.length);
  return (
    <div className="space-y-3 text-sm">
      <p className="break-words">{plural(all.length, "contact", "contacts")} in {fileName}. Pick the people you sell to: only they are saved in Canon, and nobody is picked for you.</p>
      <p className="text-xs text-muted-foreground">
        Canon takes the name, company, title, emails, phone numbers, website and note. It leaves out pictures, birthdays, home addresses and fax numbers.
        {!mayAddFields && " Websites and notes come in only if an admin has added a Website and a Note field to people."}
        {book.left > 0 && ` ${count(book.left)} more ${book.left === 1 ? "has" : "have"} no name, or nothing beside it, and can't be added.`}
      </p>
      <input type="search" aria-label="Search contacts" placeholder="Search name, company or number" value={search} onChange={(e) => { setSearch(e.target.value); setShown(PICK_PAGE); }}
        className="w-full border border-border bg-card px-3 py-2.5 text-base outline-none focus:border-primary sm:py-2 sm:text-sm" />
      <div className="border border-border">
        <PickBar onScreen={page.map((c) => c.id)} picked={picked} count={picked.size} label="Select everyone shown" disabled={disabled} onPick={onPick} className="min-h-11" />
        {parts.map(({ title, rows }) => (
          <section key={title} aria-label={title}>
            <h3 className="border-b border-border bg-muted/30 px-4 py-1.5 text-xs font-medium text-muted-foreground">{title}</h3>
            <ul className="divide-y divide-border">
              {rows.map((c) => (
                <li key={c.id}>
                  <label className="flex min-h-11 cursor-pointer items-start gap-3 px-4 py-2 hover:bg-muted/50">
                    <input type="checkbox" className="mt-1" checked={picked.has(c.id)} disabled={disabled} onChange={() => toggle(c.id)} />
                    <span className="min-w-0">
                      <span className="block break-words font-medium">{c.name || c.emails[0]}</span>
                      {(c.title || c.company) && <span className="block break-words">{[c.title, c.company !== c.name && c.company].filter(Boolean).join(", ")}</span>}
                      <span className="block break-words text-xs text-muted-foreground">{[c.phones[0], c.name && c.emails[0]].filter(Boolean).join(" · ") || (c.name ? "No number or email" : "No name or number")}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {!found.length && <p className="px-4 py-3 text-muted-foreground">Nobody matches {search.trim()}.</p>}
        <ShowMore hidden={found.length - page.length} onMore={() => setShown((n) => n + PICK_PAGE)} />
      </div>
    </div>
  );
}
