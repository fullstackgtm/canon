"use client";

import { useCustomizeMode } from "@/components/customize/customize-mode";
import { House } from "lucide-react";
import { useMemo } from "react";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { api } from "../../../convex/_generated/api";
import { useViewerSnapshot } from "./viewer-snapshot";
import { useObjectLabels } from "../records/object-labels";
import { HOME_HREF, navFor, type NavSection } from "./nav";

/**
 * The sidebar's and the palette's sections: the fixed pages less those workspace.nav hides from the viewer, each
 * object's list named as the workspace calls the object, and a
 * Records group of the org's own objects (CP7d), and an item for each module on in the workspace. `home` is where /dashboard opens; null until the nav has loaded.
 */
export function useNav(): { sections: readonly NavSection[]; home: string | null; tools: NavSection | null } {
  const available = useOptionalQuery(api.integrationsAvailable.status);
  const objects = useOptionalQuery(api.customObjects.list);
  const nav = useOptionalQuery(api.recipeViews.nav);
  const storedPages = useOptionalQuery(api.recipeViews.workspacePages);
  const drafts = useCustomizeMode()?.workflowPages;
  const pages = useMemo(() => [...new Map([...(storedPages ?? []), ...(drafts ?? [])].map((p) => [p.slug, p])).values()], [storedPages, drafts]);
  const modules = useOptionalQuery(api.shell.modules);
  const names = useObjectLabels();
  const { mine } = useViewerSnapshot();
  const tasks = Boolean(mine.objects.task?.read);
  return useMemo(() => {
    const { sections, tools, home } = navFor({ nav, modules, available, pages, tasks, objects, plural: (o) => names(o)?.pluralLabel });
    const primary: NavSection = { label: "Workspace", items: [{ label: "Home", href: HOME_HREF, icon: House }] };
    return { tools, sections: [primary, ...sections], home };
  }, [objects, nav, modules, names, available, pages, tasks]);
}

export function useNavSections(): readonly NavSection[] {
  return useNav().sections;
}
