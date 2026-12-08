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
}: Props) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [busyId, setBusyId] = useState<string | null>(null);
  const open = joinable.length > 0;
  useModalGate("joinYourTeam", open);

  async function handleJoin(entry: JoinableWorkspace) {
    setBusyId(entry.workspace_id);
    try {
      await WorkspacesService.join(entry.workspace_id);
      await afterWorkspaceJoined();
      toast({
        title: t("workspaces.join.successTitle"),
        description: t("workspaces.join.successDescription", { workspace: entry.workspace_name }),
      });
      onDismiss();
      onJoined?.({ workspaceId: entry.workspace_id });
    } catch (error) {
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
  const displayDomain = joinable.find((entry) => entry.matched_domain)?.matched_domain ?? domain;
  const isolatedDomain = displayDomain ? isolate(displayDomain) : null;

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onDismiss()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {invited || !isolatedDomain
              ? t("workspaces.join.title")
              : t("workspaces.join.domainTitle", { domain: isolatedDomain })}
          </DialogTitle>
          <DialogDescription>
            {invited
              ? t("workspaces.join.invitedDescription")
              : isolatedDomain
                ? t("workspaces.join.description", { domain: isolatedDomain })
                : t("workspaces.join.descriptionFallback")}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-80 overflow-y-auto space-y-1.5">
          {joinable.map((entry) => {
            const pending = entry.request_state === "pending";
            const busy = busyId === entry.workspace_id;
            const canJoinDirectly = entry.source === "invitation" && entry.mode === "join";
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
                  <p className="text-[11px] text-secondary truncate mt-0.5">
                    {entry.source === "invitation"
                      ? t("workspaces.join.invitedBy", {
                          inviter: entry.inviter_name || entry.inviter_email || "",
                          role: t(`settingsPage.workspace.role.${entry.role}`),
                        })
                      : t("workspaces.join.memberCount", { count: entry.member_count })}
                  </p>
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
