import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "./icons";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "./ui/dialog";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { useAuth } from "../hooks/useAuth";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { useDelayedFlag } from "../hooks/useDelayedFlag";
import { useToast } from "./ui/useToast";
import { discoveryEmailDomain } from "../utils/personalEmailDomains";
import { isolate } from "../utils/bidiIsolate";

interface Props {
  defaultName?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (workspaceId: string) => void;
}

export default function CreateWorkspaceDialog({
  defaultName,
  open,
  onOpenChange,
  onCreated,
}: Props) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <CreateWorkspaceDialogForm
          defaultName={defaultName}
          open={open}
          onOpenChange={onOpenChange}
          onCreated={onCreated}
        />
      </DialogContent>
    </Dialog>
  );
}

function CreateWorkspaceDialogForm({ defaultName, open, onOpenChange, onCreated }: Props) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { user } = useAuth();
  const createWorkspace = useWorkspaceStore((s) => s.createWorkspace);
  const setActive = useWorkspaceStore((s) => s.setActiveWorkspaceId);
  // An API that predates discovery leaves the field off every loaded workspace.
  // When the store has loaded with no workspaces (first-workspace creation), assume supported.
  const discoverySupported = useWorkspaceStore(
    (s) =>
      s.workspaces.some((workspace) => workspace.discoverable_domains !== undefined) ||
      (s.loaded && s.workspaces.length === 0)
  );
  const [name, setName] = useState(defaultName ?? "");
  const [discoverable, setDiscoverable] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const showSpinner = useDelayedFlag(submitting);

  const workDomain = discoverySupported
    ? discoveryEmailDomain(user?.email, user?.emailVerified)
    : null;

  useEffect(() => {
    if (!open) return;
    setName(defaultName ?? "");
    setDiscoverable(false);
  }, [defaultName, open]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setSubmitting(true);
    try {
      const wantsDiscovery = Boolean(workDomain && discoverable);
      const workspace = await createWorkspace(
        name.trim(),
        wantsDiscovery ? { discoverable: true } : undefined
      );
      setActive(workspace.id);
      onOpenChange(false);
      // The API creates the workspace private when the email can't anchor discovery (a free-mail
      // domain its broader list knows, say), and says so with an empty list. Leave legacy APIs
      // (which omit the field entirely) on the normal creation toast.
      const discoveryRefused =
        wantsDiscovery &&
        Array.isArray(workspace.discoverable_domains) &&
        workspace.discoverable_domains.length === 0;
      toast({
        title: t("workspaces.created.title"),
        description: discoveryRefused
          ? t("workspaces.create.discoverableRefused")
          : t("workspaces.created.description", { name: workspace.name }),
        ...(discoveryRefused ? { duration: 6000 } : {}),
      });
      onCreated?.(workspace.id);
    } catch (error) {
      toast({
        title: t("workspaces.create.errorTitle"),
        description: error instanceof Error ? error.message : t("common.unknownError"),
        variant: "destructive",
      });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("workspaces.create.title")}</DialogTitle>
        <DialogDescription>{t("workspaces.create.description")}</DialogDescription>
      </DialogHeader>
      <form onSubmit={handleSubmit} className="space-y-3">
        <div className="space-y-1.5">
          <Label htmlFor="workspace-name" className="text-xs font-medium">
            {t("workspaces.create.nameLabel")}
          </Label>
          <Input
            dir="auto"
            id="workspace-name"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("workspaces.create.namePlaceholder")}
            maxLength={80}
          />
        </div>
        {workDomain && (
          <div className="pt-1">
            <Checkbox
              checked={discoverable}
              onChange={setDiscoverable}
              disabled={submitting}
              className="items-start py-1 text-xs"
            >
              <span className="block font-medium text-primary">
                {t("workspaces.create.discoverableLabel", { domain: isolate(`@${workDomain}`) })}
              </span>
              <span className="block text-[11px] text-secondary mt-0.5 leading-snug">
                {t("workspaces.create.discoverableHint")}
              </span>
            </Checkbox>
          </div>
        )}
        <DialogFooter className="pt-2">
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            {t("common.cancel")}
          </Button>
          <Button type="submit" disabled={!name.trim() || submitting}>
            {showSpinner && <Loader2 className="me-1.5 h-3.5 w-3.5 animate-spin" />}
            {submitting ? t("workspaces.create.submitting") : t("workspaces.create.submit")}
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
