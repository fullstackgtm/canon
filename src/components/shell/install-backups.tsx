"use client";

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { BACKUP_GUIDE, backupNotice, type BackupNotice, type InstallBackups } from "@/lib/installBackups";

const SELFHOST = process.env.NEXT_PUBLIC_CANON_SELFHOST === "true";
const HIDDEN = "canon-backup-tip-hidden";

/** Read when the page opens: undefined until then, and for everyone but an admin of a self-hosted install. */
function useInstallBackups() {
  const { me, mine } = useViewerSnapshot();
  const [read, setRead] = useState<{ status: InstallBackups | null; at: number }>();
  const mayRead = SELFHOST && !mine.preview && me.role === "admin";
  useEffect(() => {
    if (!mayRead) return;
    const stop = new AbortController();
    fetch("/api/selfhost/backups", { signal: stop.signal })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error("No answer"))))
      .then((status) => setRead({ status, at: Date.now() }), () => {});
    return () => stop.abort();
  }, [mayRead]);
  return mayRead ? read : undefined;
}

function Notice({ notice, onHide }: { notice: BackupNotice; onHide?: () => void }) {
  return (
    <div className="flex items-start gap-3 border border-border bg-muted/30 px-3 py-3 text-sm">
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-medium">{notice.title}</p>
        <p className="text-muted-foreground">{notice.body}</p>
        {notice.command && <code className="block break-all bg-muted px-2 py-1 font-mono text-xs">{notice.command}</code>}
        {notice.detail && <p className="break-words text-xs text-muted-foreground">What Canon got back: {notice.detail}</p>}
        <a className="inline-block underline" href={BACKUP_GUIDE} target="_blank" rel="noreferrer">How backups work</a>
      </div>
      {onHide && <button type="button" aria-label="Hide this" onClick={onHide} className="shrink-0 p-1 text-muted-foreground hover:text-foreground"><X className="size-4" /></button>}
    </div>
  );
}

/** On Home: what an admin of a self-hosted install has to do about its backups, if anything. */
export function InstallBackupsNotice() {
  const read = useInstallBackups();
  const [hidden, setHidden] = useState<string | null>();
  useEffect(() => {
    let saved = null;
    try { saved = window.localStorage.getItem(HIDDEN); } catch { /* No storage: hidden until reload. */ }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setHidden(saved);
  }, []);
  const notice = read && backupNotice(read.status, read.at);
  if (!notice || (notice.tip && (hidden === undefined || hidden === notice.id))) return null;
  function hide(id: string) {
    setHidden(id);
    try { window.localStorage.setItem(HIDDEN, id); } catch { /* Hidden until reload. */ }
  }
  return <section aria-label="Backups"><Notice notice={notice} onHide={notice.tip ? () => hide(notice.id) : undefined} /></section>;
}

const when = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const size = (bytes: number) => (bytes < 1_000_000 ? "under 1 MB" : bytes < 1_000_000_000 ? `${Math.round(bytes / 1_000_000)} MB` : `${(bytes / 1_000_000_000).toFixed(1)} GB`);

/** In Settings: when this install was last backed up, where to, and what to do about it. */
export function InstallBackupsSection() {
  const read = useInstallBackups();
  if (!read) return null;
  const { status } = read, notice = backupNotice(status, read.at);
  const facts: [string, string][] = !status ? [] : [
    ["Last good backup", status.last ? `${when(status.last.at)}, ${size(status.last.bytes)}` : "None yet"],
    ...(status.folder ? [["Folder", `${status.folder.path}${status.folder.chosen ? "" : ", next to Canon’s own folder"}`] satisfies [string, string]] : []),
    ...(status.bucket ? [["Bucket", `${status.bucket}, encrypted. ${status.lastSent ? `Last copy ${when(status.lastSent.at)}` : "No copy yet"}`] satisfies [string, string]] : []),
  ];
  return (
    <section aria-label="Backups" data-testid="install-backups" className="mt-8 max-w-3xl space-y-3 border-t border-border pt-5 text-sm">
      <h2 className="font-medium">Backups</h2>
      <p className="text-muted-foreground">
        {!status ? "Canon’s daily backups have not started yet. If this stays, restart Canon."
          : status.off ? "Daily backups are switched off for this install, with CANON_BACKUPS in .env. Nothing here backs up your data."
          : `Canon backs up everything in it every day, at about ${status.hour}:00. It keeps the newest seven, and one for each of the four weeks before those.`}
      </p>
      {facts.length > 0 && (
        <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr]">
          {facts.map(([label, value]) => (
            <div key={label} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="mb-2 break-words sm:mb-0">{value}</dd></div>
          ))}
        </dl>
      )}
      {notice ? <Notice notice={notice} /> : <a className="inline-block underline" href={BACKUP_GUIDE} target="_blank" rel="noreferrer">How to bring a backup back</a>}
    </section>
  );
}
