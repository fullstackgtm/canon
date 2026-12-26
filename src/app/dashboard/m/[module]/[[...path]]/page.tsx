"use client";

import { safeDecode } from "@/lib/safeUrl";
import { useParams } from "next/navigation";
import { ModulePage } from "@/components/modules/module-page";
import { ModuleUpdates } from "@/components/shell/module-updates";

/** Every installed module's pages: /dashboard/m/<module>/<page path> (docs/modules.md). */
export default function ModuleRoute() {
  const { module, path } = useParams<{ module: string; path?: string[] }>();
  return (
    <>
      <ModuleUpdates only={safeDecode(module)} className="mx-4 mt-4 md:mx-6" />
      <ModulePage key={module} module={safeDecode(module)} path={(path ?? []).map(safeDecode)} />
    </>
  );
}
