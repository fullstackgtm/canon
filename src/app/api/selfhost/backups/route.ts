import { readFile } from "node:fs/promises";
import { installAdminOnly } from "../../../../lib/installAdmin.ts";

export const dynamic = "force-dynamic";

/** What scripts/selfhost/dailyBackups.mjs last wrote about this install's backups, or null before its first start. */
export const GET = () => installAdminOnly(() => readFile("/data/backup-status.json", "utf8").then(JSON.parse).catch(() => null));
