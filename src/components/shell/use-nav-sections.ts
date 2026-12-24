"use client";

import { useCustomizeMode } from "@/components/customize/customize-mode";
import { parseRecipe } from "../../../recipes/md/parse";
import { House } from "lucide-react";
import { useMemo } from "react";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { api } from "../../../convex/_generated/api";
import { useViewerSnapshot } from "./viewer-snapshot";
import { useObjectLabels } from "../records/object-labels";
import { MODULE_ICONS, hiddenPages, moreToolsSection, withoutHidden, homeHref, visibleSections, withObjectLabels, withRecordObjects, type NavSection } from "./nav";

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
  const workflow = useCustomizeMode()?.workflow;
  const pages = useMemo(() => [...new Map([...(storedPages ?? []), ...(workflow?.targets.flatMap((t) => (parseRecipe(t.markdown).recipe.workspacePages ?? []).filter((p) => p.slug === t.target)) ?? [])].map((p) => [p.slug, p])).values()], [storedPages, workflow]);
  const modules = useOptionalQuery(api.shell.modules);
  const names = useObjectLabels();
  const { mine } = useViewerSnapshot();
  const includeTasks = Boolean(nav && modules && mine.objects.task?.read);
  return useMemo(() => {
    const hidden = hiddenPages(nav?.hidden ?? [], includeTasks);
    const named = withObjectLabels(visibleSections(hidden, modules ?? [], nav?.shown ?? []), (o) => names(o)?.pluralLabel);
    const sections = withRecordObjects(named, objects ?? []).map((section) => ({ ...section, items: section.items.filter((item) => {
      if (item.id === "linkedin") return available?.unipile === true;
      if (item.id === "agents") return available?.chatgpt === true;
      if (item.id === "ai-fields") return available?.chatgpt === true || available?.openrouter === true;
      if (item.href.startsWith("/dashboard/m/dialer") && !available?.dialer) return false;
      return true;
    }) }));
    const custom = (pages ?? []).filter((p) => p.nav === "main").map((p) => ({ id: p.slug, label: p.title, href: `/dashboard/p/${p.slug}`, icon: MODULE_ICONS[p.icon as keyof typeof MODULE_ICONS] ?? MODULE_ICONS.layout }));
    const all = withoutHidden(custom.length ? [...sections, { label: "Pages", items: custom }] : sections, hidden);
    // The off-nav tools, for the palette: the same availability and workspace.nav hiding as the sidebar.
    const tools = moreToolsSection(all);
    const visibleTools = tools && withoutHidden([{ ...tools, items: tools.items.filter((item) => {
      if (item.id === "linkedin") return available?.unipile === true;
      if (item.id === "agents") return available?.chatgpt === true;
      if (item.id === "ai-fields") return available?.chatgpt === true || available?.openrouter === true;
      return true;
    }) }], hidden)[0];
    const primary: NavSection = { label: "Workspace", items: [{ label: "Home", href: "/dashboard/home", icon: House }] };
    return { tools: visibleTools ?? null, sections: [primary, ...all], home: nav === undefined || modules === undefined || available === undefined ? null : homeHref(visibleTools ? [...sections, visibleTools] : sections, nav?.home ?? "accounts") };
  }, [objects, nav, modules, names, available, pages, includeTasks]);
}

export function useNavSections(): readonly NavSection[] {
  return useNav().sections;
}
