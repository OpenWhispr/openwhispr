import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Loader2 } from "./icons";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "./ui/dialog";
import { Button } from "./ui/button";
import { useToast } from "./ui/useToast";
import MemberAvatar from "./MemberAvatar";
import { WorkspacesService } from "../services/WorkspacesService";
import { afterWorkspaceJoined } from "../services/membershipActions";
import { useModalGate } from "../stores/modalGateStore";
import { isolate } from "../utils/bidiIsolate";
import { cn } from "./lib/utils";
import type { JoinableWorkspace } from "../types/electron";

interface Props {
  joinable: JoinableWorkspace[];
  /** Domain the matches were found on, for the headline. */
  domain: string | null;
  /** True when opened manually from the workspace switcher rather than auto-prompted. */
  manual?: boolean;
  onDismiss: () => void;
  onRequested: (workspaceId: string) => void;
  onJoined?: (entry: { workspaceId: string }) => void;
  onReload?: () => void;
}

function errorStatus(error: unknown): unknown {
  return error && typeof error === "object" && "status" in error
    ? (error as { status?: unknown }).status
    : undefined;
}

/**
 * Surfaces direct invitations and workspaces whose admins explicitly opted in
 * to domain discovery (always requiring admin approval to join).
 */
export default function JoinYourTeamModal({
  joinable,
  domain,
  manual = false,
  onDismiss,
  onRequested,
  onJoined,
  onReload,
}: Props) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [busyId, setBusyId] = useState<string | null>(null);
  const open = joinable.length > 0;
  // Hold the gate while a join/request is in flight so refreshing workspaceStore mid-join
  // cannot release the gate before onJoined hands off to NotesStructureIntroDialog.
  useModalGate("joinYourTeam", open || busyId !== null);

  async function handleJoin(entry: JoinableWorkspace) {
    setBusyId(entry.workspace_id);
    try {
      await WorkspacesService.join(entry.workspace_id);
      await afterWorkspaceJoined();
      toast({
        title: t("workspaces.join.successTitle"),
        description: t("workspaces.join.successDescription", { workspace: entry.workspace_name }),
      });
      onJoined?.({ workspaceId: entry.workspace_id });
    } catch (error) {
      // Invitation may have been revoked or expired since this list loaded: re-read so stale rows drop.
      const status = errorStatus(error);
      if (status === 404 || status === 403) {
        onReload?.();
      }
      toast({
        title: t("workspaces.join.errorTitle"),
        description: error instanceof Error ? error.message : t("common.unknownError"),
        variant: "destructive",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleRequest(entry: JoinableWorkspace) {
    setBusyId(entry.workspace_id);
    try {
      await WorkspacesService.requestJoin(entry.workspace_id);
      // Flip this row to "Requested" in place rather than closing: with several
      // matches the user may well want to ask more than one.
      onRequested(entry.workspace_id);
      toast({
        title: t("workspaces.join.requestedTitle"),
        description: t("workspaces.join.requestedDescription", {
          workspace: entry.workspace_name,
        }),
      });
    } catch (error) {
      // Discovery may have been turned off since this list loaded: re-read so stale rows drop.
      if (errorStatus(error) === 404) {
        onReload?.();
      }
      toast({
        title: t("workspaces.join.requestErrorTitle"),
        description: error instanceof Error ? error.message : t("common.unknownError"),
        variant: "destructive",
      });
    } finally {
      setBusyId(null);
    }
  }

  const invited = joinable.some((entry) => entry.source === "invitation");
  const domainMatched = joinable.some((entry) => entry.source === "domain");
  const displayDomain = joinable.find((entry) => entry.matched_domain)?.matched_domain ?? domain;
  // The "@" goes inside the isolate, or right-to-left text pulls it to the far side of the domain.
  const isolatedDomain = displayDomain ? isolate(`@${displayDomain}`) : null;

  function description(): string {
    if (invited) {
      return domainMatched && isolatedDomain
        ? t("workspaces.join.mixedDescription", { domain: isolatedDomain })
        : t("workspaces.join.invitedDescription");
    }
    return isolatedDomain
      ? t("workspaces.join.description", { domain: isolatedDomain })
      : t("workspaces.join.descriptionFallback");
  }

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && busyId === null && onDismiss()}>
      <DialogContent className="max-w-md" hideCloseButton={busyId !== null}>
        <DialogHeader>
          <DialogTitle>
            {invited || !isolatedDomain
              ? t("workspaces.join.title")
              : t("workspaces.join.domainTitle", { domain: isolatedDomain })}
          </DialogTitle>
          <DialogDescription>{description()}</DialogDescription>
        </DialogHeader>

        <div className="max-h-80 overflow-y-auto space-y-1.5">
          {joinable.map((entry) => {
            const pending = entry.request_state === "pending";
            const busy = busyId === entry.workspace_id;
            // The API decides: a domain match is always "request", and it refuses a direct join
            // without an invitation whatever the button sends.
            const canJoinDirectly = entry.mode === "join";
            return (
              <div
                key={entry.workspace_id}
                className="flex items-center gap-3 rounded-md border border-default/70 bg-surface-primary/50 px-3 py-2.5"
              >
                <MemberAvatar name={entry.workspace_name} email={null} image={entry.icon_url} />

                <div className="min-w-0 flex-1">
                  <p dir="auto" className="text-xs font-medium text-primary truncate">
                    {entry.workspace_name}
                  </p>
                  <div className="flex items-center gap-1.5 mt-1">
                    {/* Only an invitation shows who is inside: a domain match must not reveal
                        members before an admin approves the request. */}
                    {entry.source === "invitation" && entry.members.length > 0 && (
                      <div className="flex -space-x-1.5">
                        {entry.members.map((member) => (
                          <span
                            key={member.email}
                            className="ring-1 ring-surface-primary rounded-full"
                          >
                            <MemberAvatar
                              name={member.name}
                              email={member.email}
                              image={member.image}
                              size="sm"
                            />
                          </span>
                        ))}
                      </div>
                    )}
                    <p className="text-[11px] text-secondary truncate">
                      {entry.source === "invitation"
                        ? t("workspaces.join.invitedBy", {
                            inviter: entry.inviter_name || entry.inviter_email || "",
                            role: t(`settingsPage.workspace.role.${entry.role}`),
                          })
                        : t("workspaces.join.memberCount", { count: entry.member_count })}
                    </p>
                  </div>
                </div>

                {pending ? (
                  <span
                    className={cn(
                      "shrink-0 inline-flex items-center gap-1 h-7 px-2 rounded-md",
                      "text-[11px] font-medium text-secondary bg-text-primary/5"
                    )}
                  >
                    <Check className="h-3 w-3" />
                    {t("workspaces.join.requested")}
                  </span>
                ) : (
                  <Button
                    size="sm"
                    variant={canJoinDirectly ? "default" : "outline"}
                    className="shrink-0"
                    onClick={() =>
                      void (canJoinDirectly ? handleJoin(entry) : handleRequest(entry))
                    }
                    disabled={busyId !== null}
                  >
                    {busy && <Loader2 className="me-1.5 h-3.5 w-3.5 animate-spin" />}
                    {canJoinDirectly ? t("workspaces.join.join") : t("workspaces.join.request")}
                  </Button>
                )}
              </div>
            );
          })}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onDismiss} disabled={busyId !== null}>
            {manual ? t("common.close") : t("workspaces.join.notNow")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
