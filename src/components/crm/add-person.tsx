"use client";

/**
 * Add people, from any page: Home, a search that found nobody and the People page all open this one dialog
 * (lib/open-add-person.ts). It lives in the dashboard shell, so moving to another page doesn't take it away, and it
 * comes back as it was when a phone dropped the page.
 */
import { useCallback, useEffect, useState } from "react";
import { announceRecordsSaved } from "@/components/records/record-context";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { currentAddPerson, OPEN_ADD_PERSON } from "@/lib/open-add-person";
import { useKept } from "@/lib/tab-draft";
import { AddRecordsDialog, newDraft, type AddDraft } from "./add-records-dialog";

export function AddPerson() {
  const { me, mine } = useViewerSnapshot();
  const key = `canon:add-person:${me._id}:${mine.scope}`;
  return <Held key={key} name={key} />;
}

function Held({ name }: { name: string }) {
  const session = useViewerSession();
  // Where it was open: it comes back by itself on that page only. Anywhere else, the draft waits for the next opening.
  const [at, setAt] = useKept<string | null>(`${name}:open`, null);
  const [open, setShown] = useState(() => at !== null && at === window.location.pathname);
  const setOpen = useCallback((next: boolean) => { setShown(next); setAt(next ? window.location.pathname : null); }, [setAt]);
  const held = useKept<AddDraft>(name, newDraft());
  const [draft, setDraft] = held;
  const [question, ask] = useConfirm();
  useEffect(() => {
    const show = async (event: Event) => {
      const asked = currentAddPerson(session, event);
      if (!asked) return;
      const text = asked.text.trim();
      const unfinished = draft.met?.name ?? draft.text.trim();
      if (text && unfinished && (draft.met || unfinished !== text)) {
        if (await ask({ title: `Start over with ${text}?`, description: draft.met ? `What you wrote about ${unfinished} isn't saved yet.` : `You were adding ${unfinished.split("\n")[0].slice(0, 60)}, which isn't saved yet.`, confirmLabel: "Start over", destructive: true })) setDraft(newDraft(text));
      } else if (text) setDraft((was) => (was.text.trim() === text ? was : newDraft(text)));
      if (session.isActive()) setOpen(true);
    };
    const listener = (event: Event) => void show(event);
    window.addEventListener(OPEN_ADD_PERSON, listener);
    return () => window.removeEventListener(OPEN_ADD_PERSON, listener);
  }, [session, draft, setDraft, setOpen, ask]);
  return (
    <>
      {question}
      <AddRecordsDialog open={open} onOpenChange={setOpen} object="contact" held={held} onAdded={() => announceRecordsSaved(session, [], ["contact"])} />
    </>
  );
}
