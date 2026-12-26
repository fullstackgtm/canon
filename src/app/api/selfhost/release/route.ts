import { installAdminOnly } from "../../../../lib/installAdmin.ts";
import { installedRelease } from "../../../../lib/releaseCheck.ts";

export const dynamic = "force-dynamic";

/** The release this install runs and any newer one (src/lib/releaseCheck.ts). */
export const GET = () => installAdminOnly(installedRelease);
