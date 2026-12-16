"use client";

import { useAuth, useOrganization, useOrganizationList, useUser } from "@clerk/nextjs";
import { useRouter } from "next/navigation";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { Building2, Check, ChevronsUpDown, Loader2, Plus } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { viewerToast } from "@/lib/viewer-toast";
import { useViewerSession } from "./viewer-session";
import { useViewerSnapshot } from "./viewer-snapshot";
import { useViewerTask } from "./use-viewer-task";
import { cn, getErrorMessage } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/**
 * Other pages (Settings → Workspace) open the switcher's New workspace dialog through this event, so the dialog
 * and its Clerk calls live only here, where Clerk is known to be configured.
 */
const NEW_WORKSPACE_EVENT = "canon-new-workspace";
// The shell mounts a switcher in the sidebar and another in the mobile drawer, which unmounts on close, so this
// state is shared across instances: a count of switchers that can create, and the research waiting to start.
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
let creators = 0;
/** True when a mounted switcher can create a workspace: Clerk is configured and allows this user to create one. */
export function useCanCreateWorkspace() {
  return useSyncExternalStore(subscribe, () => creators > 0, () => false);
}
export function openNewWorkspaceDialog() {
  window.dispatchEvent(new Event(NEW_WORKSPACE_EVENT));
}

/** A name that reads as a web domain ("thetradedesk.com", "https://www.acme.io/"); the server re-checks it. */
export function domainFromWorkspaceName(name: string): string | null {
  const host = name.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "").replace(/^(www\.)+/, "");
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/.test(host) ? host : null;
}

/** A new workspace named after a domain, waiting for its Canon row before its research starts. */
type PendingResearch = { clerkOrgId: string; userId: string; sessionId: string; domain: string };
const PENDING_KEY = "canon-new-workspace-research";
let pendingLoaded = false;
let pendingResearch: PendingResearch | null = null;
function getPending(): PendingResearch | null {
  if (!pendingLoaded && typeof window !== "undefined") {
    pendingLoaded = true;
    try {
      const raw = window.sessionStorage.getItem(PENDING_KEY);
      pendingResearch = raw ? (JSON.parse(raw) as PendingResearch) : null;
    } catch {
      pendingResearch = null;
    }
  }
  return pendingResearch;
}
function setPending(value: PendingResearch | null) {
  pendingLoaded = true;
  pendingResearch = value;
  try {
    if (value) window.sessionStorage.setItem(PENDING_KEY, JSON.stringify(value));
    else window.sessionStorage.removeItem(PENDING_KEY);
  } catch {
    // Storage blocked: the research still starts while this tab stays open.
  }
}

/** Workspace switcher. Only rendered when Clerk is configured. */
export function OrgSwitcher({ collapsed }: { collapsed?: boolean }) {
  const { organization } = useOrganization();
  const { userId, sessionId } = useAuth();
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  const { user } = useUser();
  const { userMemberships, setActive, createOrganization } = useOrganizationList({
    userMemberships: { infinite: true },
  });
  const router = useRouter();
  const memberships = userMemberships?.data ?? [];

  const [switching, setSwitching] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const canCreate = Boolean(createOrganization) && user?.createOrganizationEnabled !== false;
  useEffect(() => {
    if (!canCreate) return;
    creators += 1;
    notify();
    return () => { creators -= 1; notify(); };
  }, [canCreate]);
  useEffect(() => {
    if (!canCreate) return;
    const open = () => setCreating(true);
    window.addEventListener(NEW_WORKSPACE_EVENT, open);
    return () => window.removeEventListener(NEW_WORKSPACE_EVENT, open);
  }, [canCreate]);
  const handleSwitch = (orgId: string, createdName?: string) => {
    if (!session.isActive() || orgId === organization?.id || !setActive || switching || !sessionId || !userId) return;
    setSwitching(orgId);
    const domain = createdName && domainFromWorkspaceName(createdName);
    const pending = domain ? { clerkOrgId: orgId, userId, sessionId, domain } : null;
    setPending(pending);
    void session.run(
      (client) => client.step(() => setActive({ organization: orgId, redirectUrl: "/dashboard" })),
      () => { setSwitching(null); },
      (cause) => {
        if (getPending() === pending) setPending(null);
        setSwitching(null);
        void viewerToast(session).error(getErrorMessage(cause) || (createdName
          ? `Created "${createdName}" but couldn't switch to it. Pick it from the list.`
          : "Couldn't switch workspace. Try again."));
        if (createdName && userMemberships?.revalidate) {
          void session.run((client) => client.step(() => userMemberships.revalidate()), () => {}, () => {});
        }
      },
    );
  };

  // Canon's name wins for the active workspace: a rename in Settings shows at once, before Clerk catches up.
  const canonOrg = useQuery(api.organizations.current);
  const canonName = canonOrg && canonOrg.clerkOrgId === organization?.id ? canonOrg.name : undefined;
  const nameFor = (id: string, clerkName: string) => (id === organization?.id && canonName) || clerkName;
  const label = organization ? nameFor(organization.id, organization.name) : "Select workspace";

  // Consume the handoff once, after Clerk and Canon agree on the creator and destination.
  const clerkOrgId = canonOrg?.clerkOrgId;
  useEffect(() => {
    if (!session.isActive() || !clerkOrgId) return;
    const pending = getPending();
    if (!pending) return;
    setPending(null);
    if (mine.preview || pending.sessionId !== sessionId || pending.userId !== userId || pending.clerkOrgId !== clerkOrgId) return;
    const { domain } = pending;
    if (typeof domain !== "string" || domainFromWorkspaceName(domain) !== domain) return;
    void session.run(
      async (client) => {
        await client.mutation(api.organizations.updateSettings, { domain });
        return client.mutation(api.icpSuggestions.request, {});
      },
      (suggestionId) => {
        if (suggestionId) void viewerToast(session).success(`Researching ${domain} to suggest an ICP.`);
        router.push("/dashboard/icps");
      },
      (cause) => {
        void viewerToast(session).error(getErrorMessage(cause) || `Couldn't start research on ${domain}. Set the domain in Settings → Workspace.`);
      },
    );
  }, [clerkOrgId, userId, sessionId, session, mine.preview, router]);

  return (
    <div className="border-b border-sidebar-border px-2 py-2">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size={collapsed ? "icon" : "default"}
            title={collapsed ? label : undefined}
            className={cn(
              "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-foreground",
              collapsed ? "size-8 w-full" : "h-9 w-full justify-between gap-2 px-2",
            )}
          >
            {collapsed ? (
              <Building2 className="size-4" />
            ) : (
              <>
                <span className="flex items-center gap-2 truncate">
                  <Building2 className="size-4 shrink-0" />
                  <span className="truncate text-sm">{label}</span>
                </span>
                <ChevronsUpDown className="size-3.5 shrink-0 opacity-50" />
              </>
            )}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side={collapsed ? "right" : "bottom"} align="start" className="w-56">
          {memberships.length === 0 && (
            <DropdownMenuItem disabled>No workspaces</DropdownMenuItem>
          )}
          {memberships.map((mem) => (
            <DropdownMenuItem
              key={mem.organization.id}
              disabled={switching !== null}
              onClick={() => void handleSwitch(mem.organization.id)}
              className="flex items-center gap-2"
            >
              <span className="truncate">{nameFor(mem.organization.id, mem.organization.name)}</span>
              {switching === mem.organization.id && <Loader2 className="ml-auto size-4 shrink-0 animate-spin" />}
              {mem.organization.id === organization?.id && (
                <Check className="ml-auto size-4 shrink-0" />
              )}
            </DropdownMenuItem>
          ))}
          {canCreate && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={switching !== null}
                onClick={() => setCreating(true)}
                className="flex items-center gap-2"
              >
                <Plus className="size-4 shrink-0" />
                <span>New workspace…</span>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {canCreate && createOrganization && (
        <NewWorkspaceDialog
          open={creating}
          onOpenChange={setCreating}
          onCreate={(name) => createOrganization({ name })}
          onCreated={(id, name) => handleSwitch(id, name)}
        />
      )}
    </div>
  );
}

/** Names a new, empty workspace. The Clerk webhook creates its Canon row, as for a first workspace. */
function NewWorkspaceDialog({
  open,
  onOpenChange,
  onCreate,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (name: string) => Promise<{ id: string }>;
  onCreated: (id: string, name: string) => void;
}) {
  const [name, setName] = useState("");
  const { busy: pending, run, session } = useViewerTask();
  const trimmed = name.trim();

  const submit = () => {
    if (!trimmed) return;
    void run(
      (client) => client.step(() => onCreate(trimmed)),
      (organization) => {
        setName("");
        onOpenChange(false);
        onCreated(organization.id, trimmed);
      },
      (cause) => { void viewerToast(session).error(getErrorMessage(cause) || "Couldn't create the workspace. Try again."); },
    );
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next); }}>
      <DialogContent>
        <form onSubmit={(e) => { e.preventDefault(); void submit(); }} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>New workspace</DialogTitle>
            <DialogDescription>
              A separate workspace with its own records, settings and integrations. Nothing is shared with
              your current workspace, and you can switch back any time. Name it after a company domain, like
              acme.com, and Canon researches that company to suggest an ICP.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="new-workspace-name">Name</Label>
            <Input
              id="new-workspace-name"
              autoFocus
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!trimmed || pending}>
              {pending && <Loader2 className="size-4 animate-spin" />}
              Create workspace
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Static stand-in used when Clerk keys are absent (local dev). */
export function DevOrgSwitcher({ collapsed }: { collapsed?: boolean }) {
  return (
    <div
      className={cn(
        "flex items-center gap-2 border-b border-sidebar-border px-4 py-3 text-sm text-sidebar-foreground/70",
        collapsed && "justify-center px-0",
      )}
      title="Dev Workspace"
    >
      <Building2 className="size-4 shrink-0" />
      {!collapsed && <span>Dev Workspace</span>}
    </div>
  );
}
