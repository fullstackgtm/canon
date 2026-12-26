"use client";

/** How to get the file with someone's contacts, for each place they keep them. The steps are those of Apple's, Google's and Microsoft's help pages, read 2026-12-26. */
import { ChevronRight } from "lucide-react";

const PLACES = [
  { name: "iPhone", steps: ["In Contacts, tap Lists and hold your finger on a list, such as All iCloud.", "Tap Export, choose what to include, then Done.", "Save it to Files, then choose that file here."] },
  { name: "iCloud on a computer", steps: ["On icloud.com/contacts, open the select menu and choose Select All Contacts.", "Open the actions menu and choose Export vCard."] },
  { name: "Mac", steps: ["In Contacts, select the people: Command-A selects them all.", "Choose File, Export, Export vCard. A Contacts Archive won't work here."] },
  { name: "Android", steps: ["In Google's Contacts app, tap Fix & manage, then Export to file.", "Choose the account and tap Export to .VCF file."] },
  { name: "Google Contacts on a computer", steps: ["On contacts.google.com, tick a contact, then choose Selection Actions, All.", "Choose More actions, Export, Google CSV, Export."] },
  { name: "Outlook", steps: ["Open People, then Export contacts. On the web it is under Manage contacts.", "Choose which contacts, then Export.", "In classic Outlook: File, Open & Export, Import/Export, Export to a file, Comma Separated Values."] },
] as const;

export function ContactsHelp({ className }: { className?: string }) {
  return (
    <details className={`group text-left text-sm ${className ?? ""}`}>
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 text-primary underline-offset-2 hover:underline sm:min-h-8 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-4 shrink-0 transition-transform group-open:rotate-90" aria-hidden />Bring in contacts from your phone, Google or Outlook
      </summary>
      <p className="mt-1 text-muted-foreground">Export them to a file and choose it here. You pick who you sell to, and only they are saved in Canon.</p>
      <dl className="mt-2 divide-y divide-border border-y border-border">
        {PLACES.map(({ name, steps }) => (
          <div key={name} className="py-2">
            <dt className="font-medium">{name}</dt>
            <dd><ol className="ml-5 list-decimal text-muted-foreground">{steps.map((step) => <li key={step}>{step}</li>)}</ol></dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
