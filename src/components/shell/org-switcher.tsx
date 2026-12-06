"use client";

import { useOrganization, useOrganizationList, useUser } from "@clerk/nextjs";
import { useRouter } from "next/navigation";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { Building2, Check, ChevronsUpDown, Loader2, Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "@/lib/toast";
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

/** Workspace switcher. Only rendered when Clerk is configured. */
export function OrgSwitcher({ collapsed }: { collapsed?: boolean }) {
  const { organization } = useOrganization();
  const { user } = useUser();
  const { userMemberships, setActive, createOrganization } = useOrganizationList({
    userMemberships: { infinite: true },
  });
  const router = useRouter();
  const memberships = userMemberships?.data ?? [];

  const [switching, setSwitching] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const canCreate = Boolean(createOrganization) && user?.createOrganizationEnabled !== false;
  const handleSwitch = async (orgId: string) => {
    if (orgId === organization?.id || !setActive || switching) return;
    setSwitching(orgId);
    try {
      await setActive({ organization: orgId });
      router.push("/dashboard");
    } catch (e) {
      void toast.error(getErrorMessage(e) || "Couldn't switch workspace. Try again.");
    } finally {
      setSwitching(null);
    }
  };

  // Canon's name wins for the active workspace: a rename in Settings shows at once, before Clerk catches up.
  const canonOrg = useQuery(api.organizations.current);
  const canonName = canonOrg && canonOrg.clerkOrgId === organization?.id ? canonOrg.name : undefined;
  const nameFor = (id: string, clerkName: string) => (id === organization?.id && canonName) || clerkName;
  const label = organization ? nameFor(organization.id, organization.name) : "Select workspace";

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
      {canCreate && createOrganization && setActive && (
        <NewWorkspaceDialog
          open={creating}
          onOpenChange={setCreating}
          onCreate={async (name) => {
            // Only creation errors reach the dialog's retry; a failed switch must not create a second workspace.
            const org = await createOrganization({ name });
            try {
              await setActive({ organization: org.id });
              router.push("/dashboard");
            } catch (e) {
              void toast.error(getErrorMessage(e) || `Created "${name}" but couldn't switch to it. Pick it from the list.`);
            } finally {
              void userMemberships?.revalidate?.();
            }
          }}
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
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const trimmed = name.trim();

  const submit = async () => {
    if (!trimmed || pending) return;
    setPending(true);
    try {
      await onCreate(trimmed);
      setName("");
      onOpenChange(false);
    } catch (e) {
      void toast.error(getErrorMessage(e) || "Couldn't create the workspace. Try again.");
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next); }}>
      <DialogContent>
        <form onSubmit={(e) => { e.preventDefault(); void submit(); }} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>New workspace</DialogTitle>
            <DialogDescription>
              A separate workspace with its own records, settings and integrations. Nothing is shared with
              your current workspace, and you can switch back any time.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="new-workspace-name">Name</Label>
            <Input
              id="new-workspace-name"
              autoFocus
              maxLength={100}
              placeholder="e.g. The Trade Desk test"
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
