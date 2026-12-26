"use client";

/** The PDFs on an email being written, from a deal or to a person on none (convex/dealEmails.ts). */
import { useRef, useState, type ReactNode } from "react";
import { FileText, Loader2, Paperclip, X } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { AttachedFile } from "../../../convex/dealEmails";
import { FILE_BYTES_MAX, FILES_MAX, pdfProblem } from "../../../convex/lib/email/deal";
import { btn } from "@/components/records/record-parts";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { getErrorMessage } from "@/lib/utils";
import { fileSize } from "./email-extras";

export type EmailFiles = {
  ids: Id<"emailFiles">[];
  /** Why the email can't go yet, or null. */
  held: string | null;
  clear: () => void;
  /** The files and the way to add one. `own`: the email goes from their own mail program, where Canon can't put them on it, and says so. */
  draw: (own: boolean) => ReactNode;
};
type On = { dealId: string } | { contactId: string };

export function useEmailFiles(on: On, start: AttachedFile[] = []): EmailFiles {
  const [files, setFiles] = useState(start);
  const [attaching, setAttaching] = useState(0);
  return {
    ids: files.map((f) => f.id), held: attaching ? "Wait until the file is attached." : null, clear: () => setFiles([]),
    draw: (own) => <Files on={on} files={files} own={own} onFiles={setFiles} onAttaching={(by) => setAttaching((n) => n + by)} />,
  };
}

function Files({ on, files, own, onFiles, onAttaching }: { on: On; files: AttachedFile[]; own: boolean; onFiles: (next: (files: AttachedFile[]) => AttachedFile[]) => void; onAttaching: (by: number) => void }) {
  const { busy, run, session } = useViewerTask();
  const [problem, setProblem] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const where = "dealId" in on ? "on the deal" : "on their timeline";
  function attach(file: File) {
    setProblem(null);
    if (files.reduce((sum, f) => sum + f.bytes, file.size) > FILE_BYTES_MAX) { setProblem(`Files on an email can be ${FILE_BYTES_MAX / 1048576} MB together, and ${file.name} takes it over. Send it as a link instead.`); return; }
    onAttaching(1);
    void run(async (client) => {
      const bytes = await client.step(() => file.arrayBuffer());
      const refused = pdfProblem(new Uint8Array(bytes), file.name);
      return refused ? { refused } : { kept: await client.action(api.dealEmails.attach, { ...on, name: file.name, bytes }) };
    }, (out) => {
      onAttaching(-1);
      if ("kept" in out && out.kept) { const { kept } = out; onFiles((was) => [...was, kept]); }
      else setProblem(out.refused ?? null);
    }, (cause) => {
      onAttaching(-1);
      setProblem(getErrorMessage(cause));
    });
  }
  const detach = (file: AttachedFile) => {
    onFiles((was) => was.filter((f) => f.id !== file.id));
    // An unsent file is deleted within a day anyway, so a failure here changes nothing for them.
    void session.run((client) => client.mutation(api.dealEmails.detach, { fileId: file.id }), () => undefined, () => undefined);
  };
  return (
    <div className="space-y-2" data-testid="email-files">
      {files.length > 0 && <ul className="space-y-1" aria-label="Attached files">
        {files.map((file) => (
          <li key={file.id} className="flex items-center gap-2 border border-border px-2 py-1 text-sm">
            <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden /> <span className="min-w-0 break-all">{file.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{fileSize(file.bytes)}</span>
            <button type="button" aria-label={`Remove ${file.name}`} onClick={() => detach(file)} className="ml-auto p-1 text-muted-foreground hover:text-foreground"><X className="h-3.5 w-3.5" /></button>
          </li>
        ))}
      </ul>}
      {own && <p className="text-xs text-muted-foreground">{files.length ? <><span className="font-medium text-foreground">Attach {files.length > 1 ? "these files" : files[0].name} in your mail program too.</span> Canon can’t put {files.length > 1 ? "them" : "it"} on the email from here; it keeps {files.length > 1 ? "copies" : "a copy"} {where} once you say you sent it.</>
        : `Sending a file? You have to attach it in your mail program. Add it here as well to keep a copy ${where}.`} Your mail program adds its own signature.</p>}
      <div className="flex flex-wrap items-center gap-2">
        {files.length < FILES_MAX && <button type="button" className={btn} disabled={busy} onClick={() => picker.current?.click()} data-testid="email-attach">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Paperclip className="h-3.5 w-3.5" />} {busy ? "Attaching…" : own ? "Keep a copy of the PDF" : "Attach a PDF"}
        </button>}
        <input ref={picker} type="file" accept="application/pdf,.pdf" className="hidden" aria-label="PDF to attach" onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; if (file) attach(file); }} />
        {problem && <p role="alert" className="min-w-0 break-words text-xs text-destructive">{problem}</p>}
      </div>
    </div>
  );
}
