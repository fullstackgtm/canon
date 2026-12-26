/** What scripts/selfhost/dailyBackups.mjs keeps about the backups of a self-hosted install. */
export type InstallBackups = {
  since: number;
  off: boolean;
  hour: number;
  folder: { path: string; chosen: boolean } | null;
  bucket: string | null;
  /** Whether the folder is on the disk that holds Canon's data, as far as the container can tell. */
  oneDisk?: boolean;
  last?: { at: number; name: string; bytes: number; kept: number | null };
  lastSent?: { at: number };
  problem?: { at: number; kind: string; detail: string } | null;
  bucketProblem?: { at: number; kind: string; detail: string } | null;
  /** Since when a due backup waits for something that runs, such as an import. */
  waiting?: number | null;
  keySaved: boolean;
};

/** `id` changes when the notice is about something new. Only a tip can be hidden. */
export type BackupNotice = { id: string; tip?: boolean; title: string; body: string; command?: string; detail?: string };

export const BACKUP_GUIDE = "https://github.com/fullstackgtm/canon/blob/main/docs/updating.md#back-up-and-restore";
const NOW = "docker compose exec canoncrm node scripts/selfhost/backup.mjs --now";
const LOGS = "docker compose logs --tail 100 canoncrm";
const HOUR = 3_600_000;

const PROBLEMS: Record<string, Omit<BackupNotice, "id">> = {
  "no-place": { title: "Canon has no place for its backups", body: "Nothing is backed up yet. Give Canon a folder at /backups, or a bucket. The guide says how, also on Render and Railway." },
  full: { title: "The last backup didn’t fit on the disk", body: "Canon and the backups you have are fine. Free some space, or choose a folder on another disk. Canon tries again every hour." },
  unwritable: { title: "Canon can’t write to its backup folder", body: "Check that the folder is still there, that its disk is connected, and that Docker may use it. Then restart Canon. It tries again every hour.", command: "docker compose restart canoncrm" },
  failed: { title: "The last backup didn’t work", body: "Canon and the backups you have are fine, and it tries again every hour. If it keeps happening, the log says why.", command: LOGS },
};
const BUCKET: Record<string, string> = {
  refused: "The bucket refused it. Check the access key and secret, and that they may add files to this bucket.",
  missing: "There is no bucket with this name. Check BACKUP_S3_BUCKET and BACKUP_S3_ENDPOINT.",
  unreachable: "The bucket didn’t answer. Check BACKUP_S3_ENDPOINT and this machine’s internet connection.",
  full: "There isn’t enough room on Canon’s own disk to get it ready.",
  failed: "Sending it didn’t work.",
};

/** The one thing an admin should do about backups now, the most urgent first. Null when all is well or they are switched off. */
export function backupNotice(status: InstallBackups | null, now: number): BackupNotice | null {
  if (!status || status.off) return null;
  const { problem, bucketProblem, last, bucket, folder } = status;
  if (problem) return { id: `problem:${problem.kind}`, ...(PROBLEMS[problem.kind] ?? PROBLEMS.failed), detail: problem.detail };
  if (bucketProblem) {
    return { id: `bucket:${bucketProblem.kind}`, title: folder ? "The last backup didn’t reach your bucket" : "The last backup failed: it didn’t reach your bucket",
      body: `${BUCKET[bucketProblem.kind] ?? BUCKET.failed}${folder ? " The one in the backup folder is fine." : ""} Canon tries again every hour. After changing .env.integrations, run this in Canon’s folder:`, command: "docker compose up -d", detail: bucketProblem.detail };
  }
  if (now - (last?.at ?? status.since) > 48 * HOUR) {
    return { id: "overdue", title: last ? "Canon hasn’t been backed up for more than two days" : "Canon has not been backed up yet",
      body: status.waiting ? "Something has been running since the last one was due, such as an import, and Canon doesn’t cut that off. Once it is done, run this in Canon’s folder:" : "Canon has to be running for its daily backup. To make one now, run this in Canon’s folder:", command: NOW };
  }
  if (bucket && !status.keySaved) {
    return { id: "key", title: "Save the recovery key for your backups", body: `The copies in your bucket are encrypted. If this machine is lost, only this key opens them. Show it with this command in Canon’s folder, and keep it somewhere else, such as a password manager:`,
      command: "docker compose exec canoncrm node scripts/selfhost/backup.mjs --key" };
  }
  if (last && !bucket && (!folder?.chosen || status.oneDisk)) {
    return { id: `same-machine:${folder?.chosen ? folder.path : ""}`, tip: true, title: "Your backups are only on this machine", body: `Canon backs itself up every day, to ${folder?.path}. If this machine or its disk breaks, those go with it. Send them to a bucket or another disk too.` };
  }
  return null;
}
