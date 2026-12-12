import React, { useEffect, useId, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LogOut, Trash2, Upload } from "../icons";
import { useWorkspaceStore } from "../../stores/workspaceStore";
import { WorkspacesService } from "../../services/WorkspacesService";
import { deleteWorkspace, leaveWorkspace } from "../../services/workspaceActions";
import { useAuth } from "../../hooks/useAuth";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Toggle } from "../ui/toggle";
import { useToast } from "../ui/useToast";
import { workspaceCan } from "../../lib/capabilities";
import { getValidatedAuthGeneration } from "../../lib/authRequestContext";
import {
  WORKSPACE_ICON_INPUT_TYPES,
  WorkspaceIconUnreadableError,
  checkWorkspaceIconFile,
  encodeWorkspaceIcon,
} from "../../lib/workspaceIcon";
import { classifyWorkspaceIconError } from "../../lib/workspaceErrors";
import { privateNotesDestinationName } from "../../lib/workspaceSwitcher";
import { isEnterpriseWorkspaceEntitled } from "../onboarding/flow";
import { isolate } from "../../utils/bidiIsolate";
import { discoveryEmailDomain } from "../../utils/personalEmailDomains";
import { CloudApiError } from "../../services/cloudApi";
import { exitReducer } from "../../lib/workspaceExitFlow";
import { transferReducer } from "../../lib/workspaceTransferFlow";
import { WorkspaceExitDialog } from "../workspace/WorkspaceExitDialog";
import { TransferOwnershipDialog } from "../workspace/TransferOwnershipDialog";
import MemberAvatar from "../MemberAvatar";
import EnterpriseConsoleRow from "./EnterpriseConsoleRow";
import SettingsWorkspaceFrame from "./SettingsWorkspaceFrame";
import { PAGE_DESCRIPTION, PAGE_TITLE } from "./tableTokens";
import { useSettingsWorkspace } from "./useSettingsWorkspace";
import type { SettingsSectionType } from "../../lib/settingsNav";
import type { Workspace } from "../../types/electron";

/** The API accepts 80, so longer names already exist; they still display in full. */
export const WORKSPACE_NAME_MAX = 65;

export function canSaveWorkspaceName(draft: string, saved: string): boolean {
  const name = draft.trim();
  return name.length > 0 && name !== saved && name.length <= WORKSPACE_NAME_MAX;
}

interface WorkspaceGeneralSectionProps {
  onNavigateToSection?: (section: SettingsSectionType, subTab?: string) => void;
}

export default function WorkspaceGeneralSection({
  onNavigateToSection,
}: WorkspaceGeneralSectionProps): React.ReactElement | null {
  const { t } = useTranslation();
  const state = useSettingsWorkspace();
  const { user, isOfflineAccount } = useAuth();
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  // Held here, outside the frame and not keyed by workspace, so the Left and
  // Deleted outcomes survive the refresh that moves the store to another
  // workspace (or to none, which unmounts the frame's page).
  const [exitState, dispatchExit] = useReducer(exitReducer, { kind: "closed" });
  const [transferState, dispatchTransfer] = useReducer(transferReducer, { kind: "closed" });
  const exitTargetId = useRef<string | null>(null);
  // Taken at start, as the exit state takes the name: once the leave runs, the store forgets the
  // workspace and lands on the default, which would read as a different destination.
  const [privateNotesWorkspace, setPrivateNotesWorkspace] = useState("");
  const [transferWorkspace, setTransferWorkspace] = useState<Workspace | null>(null);

  const startExit = (workspace: Workspace, type: "startLeave" | "startDelete"): void => {
    exitTargetId.current = workspace.id;
    setPrivateNotesWorkspace(privateNotesDestinationName(workspaces, workspace.id, user?.name, t));
    dispatchExit({ type, name: workspace.name });
  };

  const startTransfer = (workspace: Workspace): void => {
    setTransferWorkspace(workspace);
    dispatchTransfer({ type: "open" });
  };

  const confirmLeave = async (): Promise<void> => {
    const workspaceId = exitTargetId.current;
    if (!workspaceId || !user?.id) throw new Error("No workspace or user to leave with");
    await leaveWorkspace(workspaceId, user.id);
  };

  const confirmDelete = async (): Promise<void> => {
    const workspaceId = exitTargetId.current;
    if (!workspaceId) throw new Error("No workspace to delete");
    await deleteWorkspace(workspaceId);
  };

  return (
    <>
      <SettingsWorkspaceFrame state={state}>
        {(workspace) => (
          <GeneralPage
            // A save or icon change still running belongs to the workspace it started on.
            key={workspace.id}
            workspace={workspace}
            discoveryDomain={discoveryEmailDomain(user?.email, user?.emailVerified)}
            isOfflineAccount={isOfflineAccount}
            onTransfer={() => startTransfer(workspace)}
            onDelete={() => startExit(workspace, "startDelete")}
            onLeave={() => startExit(workspace, "startLeave")}
          />
        )}
      </SettingsWorkspaceFrame>
      <WorkspaceExitDialog
        state={exitState}
        dispatch={dispatchExit}
        onConfirmLeave={confirmLeave}
        onConfirmDelete={confirmDelete}
        privateNotesWorkspace={privateNotesWorkspace}
        // Where the store landed after the leave or delete; with nothing listed yet, the default
        // being made, which the private notes went to.
        currentWorkspace={state.workspace?.name ?? privateNotesWorkspace}
      />
      {transferWorkspace && (
        <TransferOwnershipDialog
          workspace={transferWorkspace}
          state={transferState}
          dispatch={dispatchTransfer}
          // The dialog announces the transfer itself.
          onTransferred={() => onNavigateToSection?.("workspacePeople", "members")}
        />
      )}
    </>
  );
}

interface GeneralPageProps {
  workspace: Workspace;
  /** The caller's verified work email domain, the only one they can make discoverable. */
  discoveryDomain: string | null;
  isOfflineAccount?: boolean;
  onTransfer: () => void;
  onDelete: () => void;
  onLeave: () => void;
}

const ROW_CLASS =
  "flex items-center justify-between gap-4 border-t border-default/70 dark:border-default/60 pt-8";
// The API's discovery refusals, in the user's language rather than its English message.
const DISCOVERY_ERROR_KEYS: Record<string, string> = {
  invalid_discovery_domain: "settingsPage.workspace.general.discoveryNotAllowed",
  domain_not_owned: "settingsPage.workspace.general.discoveryNotAllowed",
  sso_enforced: "settingsPage.workspace.general.discoverySsoEnforced",
  SSO_REQUIRED: "settingsPage.workspace.general.discoverySsoRequired",
  discoverable_domains_conflict: "settingsPage.workspace.general.discoveryConflict",
  too_many_domains: "settingsPage.workspace.general.discoveryTooMany",
  default_workspace: "settingsPage.workspace.general.discoveryDefaultWorkspace",
};

const DESTRUCTIVE_PILL =
  "bg-red-solid/10 text-red hover:bg-red-solid/15 hover:text-red dark:hover:bg-red-solid/20";

function GeneralPage({
  workspace,
  discoveryDomain: workDomain,
  isOfflineAccount = false,
  onTransfer,
  onDelete,
  onLeave,
}: GeneralPageProps): React.ReactElement {
  const { t } = useTranslation();
  const { toast } = useToast();
  const refresh = useWorkspaceStore((s) => s.refresh);
  const [name, setName] = useState(workspace.name);
  const [saving, setSaving] = useState(false);
  const [discoverySaving, setDiscoverySaving] = useState(false);
  const [iconBusy, setIconBusy] = useState<"upload" | "remove" | null>(null);
  const iconInputRef = useRef<HTMLInputElement>(null);
  const iconButtonRef = useRef<HTMLButtonElement>(null);
  const iconWasBusy = useRef(false);
  const nameId = useId();
  const hintId = useId();
  const canEdit = workspaceCan(workspace, "manage_settings");
  const canTransfer = workspaceCan(workspace, "transfer_ownership");
  const canDelete = workspaceCan(workspace, "delete_workspace");
  const canLeave = workspaceCan(workspace, "leave");
  const overLimit = canEdit && name.trim().length > WORKSPACE_NAME_MAX;
  // An API that predates discovery leaves the field off and ignores changes to it.
  const discoverySupported = workspace.discoverable_domains !== undefined;
  const discoverableDomains = workspace.discoverable_domains ?? [];
  const isUserDomainDiscoverable = Boolean(workDomain && discoverableDomains.includes(workDomain));
  const otherDiscoverableDomains = discoverableDomains.filter((d) => d !== workDomain);
  // An Enterprise workspace that requires SSO provisions people through SSO: the API refuses new
  // domains there (removing one still works) and clears them when Require SSO is turned on.
  const enterpriseEntitled = isEnterpriseWorkspaceEntitled(workspace);
  const ssoEnforced = enterpriseEntitled && workspace.require_sso === true;
  const showDiscoverySection =
    discoverySupported &&
    !workspace.is_account_default &&
    ((canEdit && workDomain !== null) || discoverableDomains.length > 0);
  const busyRef = useRef(false);
  busyRef.current = saving || discoverySaving || iconBusy !== null;

  useEffect(() => {
    setName(workspace.name);
  }, [workspace.name]);

  useEffect(() => {
    if (iconBusy) {
      iconWasBusy.current = true;
      return;
    }
    if (!iconWasBusy.current) return;
    iconWasBusy.current = false;
    // Disabling the focused button, or removing Remove, left focus on the page.
    if (!document.activeElement || document.activeElement === document.body) {
      iconButtonRef.current?.focus();
    }
  }, [iconBusy]);

  function showError(description: string): void {
    toast({ title: t("common.error"), description, variant: "destructive" });
  }

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : t("common.unknownError");
  }

  function iconErrorMessage(error: unknown): string {
    if (error instanceof WorkspaceIconUnreadableError) {
      return t("settingsPage.workspace.general.iconUnreadable");
    }
    const failure = classifyWorkspaceIconError(error);
    const workspaceName = isolate(workspace.name);
    switch (failure.kind) {
      case "signInChanged":
        return t("settingsPage.workspace.general.iconSignInChanged");
      case "unavailable":
        return t("settingsPage.workspace.general.iconUnavailable");
      case "notAllowed":
        return t("settingsPage.workspace.general.iconNotAllowed", { workspace: workspaceName });
      case "ssoRequired":
        return t("settingsPage.workspace.general.iconSsoRequired", { workspace: workspaceName });
      case "rateLimited":
        return t("settingsPage.workspace.general.iconRateLimited");
      case "refused":
        return failure.message;
      default:
        return t("settingsPage.workspace.general.iconFailed");
    }
  }

  async function applyUpdate(
    update: () => Promise<unknown>,
    successTitle: string,
    describeError: (error: unknown) => string
  ): Promise<void> {
    try {
      await update();
      await refresh({ fresh: true });
      toast({ title: successTitle });
    } catch (error) {
      showError(describeError(error));
    }
  }

  async function handleSave(): Promise<void> {
    setSaving(true);
    await applyUpdate(
      () => WorkspacesService.update(workspace.id, { name: name.trim() }),
      t("settingsPage.workspace.general.saved"),
      errorMessage
    );
    setSaving(false);
  }

  async function handleIconFile(file: File): Promise<void> {
    if (iconBusy) return;
    const validation = checkWorkspaceIconFile(file);
    if (validation !== "ok") {
      showError(
        t(
          validation === "unsupported"
            ? "settingsPage.workspace.general.iconUnsupported"
            : "settingsPage.workspace.general.iconTooLarge"
        )
      );
      return;
    }
    // Pin before encoding so an account switch cannot adopt the replacement session.
    const authGeneration = getValidatedAuthGeneration();
    if (authGeneration === null) {
      showError(t("auth.unconfirmedSession"));
      return;
    }
    setIconBusy("upload");
    await applyUpdate(
      async () =>
        WorkspacesService.uploadIcon(workspace.id, await encodeWorkspaceIcon(file), authGeneration),
      t("settingsPage.workspace.general.iconUploaded"),
      iconErrorMessage
    );
    setIconBusy(null);
  }

  async function handleIconRemove(): Promise<void> {
    setIconBusy("remove");
    await applyUpdate(
      () => WorkspacesService.removeIcon(workspace.id),
      t("settingsPage.workspace.general.iconRemoved"),
      iconErrorMessage
    );
    setIconBusy(null);
  }

  // Require SSO is set in the admin console, outside this app: read the workspace again when
  // the page opens and whenever the app comes back to the front, so the section isn't stale.
  useEffect(() => {
    if (!discoverySupported || !enterpriseEntitled || isOfflineAccount) return;
    const reread = (): void => {
      if (!busyRef.current) void refresh({ fresh: true });
    };
    reread();
    window.addEventListener("focus", reread);
    return () => window.removeEventListener("focus", reread);
  }, [discoverySupported, enterpriseEntitled, isOfflineAccount, refresh]);

  function discoveryErrorMessage(error: unknown): string {
    const key = error instanceof CloudApiError && error.code && DISCOVERY_ERROR_KEYS[error.code];
    return key ? t(key) : errorMessage(error);
  }

  /**
   * The API replaces the whole list, so the change is applied to the list as it stands now, not
   * as this page last saw it: another admin's domain added meanwhile must not be dropped.
   */
  async function updateDiscoverableDomains(
    change: (current: string[]) => string[],
    successTitle: string
  ): Promise<void> {
    setDiscoverySaving(true);
    let patchAttempted = false;
    await applyUpdate(
      async () => {
        await refresh({ fresh: true });
        const storeState = useWorkspaceStore.getState();
        if (storeState.error) {
          throw new Error(t("settingsPage.workspace.loadError.title"));
        }
        const freshWorkspace = storeState.workspaces.find((w) => w.id === workspace.id);
        if (!freshWorkspace || freshWorkspace.discoverable_domains === undefined) {
          throw new Error(t("common.unknownError"));
        }
        const current = freshWorkspace.discoverable_domains;
        patchAttempted = true;
        await WorkspacesService.update(workspace.id, {
          discoverable_domains: change(current),
          expected_discoverable_domains: current,
        });
      },
      successTitle,
      (error) => {
        // A refusal may come from a stale view (another admin's change, Require SSO turned on):
        // show what the server holds now. Skip when the pre-write refresh itself failed.
        if (patchAttempted) void refresh({ fresh: true });
        return discoveryErrorMessage(error);
      }
    );
    setDiscoverySaving(false);
  }

  function handleToggleWorkDomain(nextEnabled: boolean): void {
    if (!workDomain || discoverySaving) return;
    void updateDiscoverableDomains(
      (current) => {
        const remaining = current.filter((d) => d !== workDomain);
        return nextEnabled ? [...remaining, workDomain] : remaining;
      },
      t(
        nextEnabled
          ? "settingsPage.workspace.general.discoveryEnabled"
          : "settingsPage.workspace.general.discoveryDisabled"
      )
    );
  }

  function handleRemoveDiscoverableDomain(domain: string): void {
    if (discoverySaving) return;
    void updateDiscoverableDomains(
      (current) => current.filter((d) => d !== domain),
      t("settingsPage.workspace.general.discoveryDomainRemoved", { domain: isolate(`@${domain}`) })
    );
  }

  return (
    <div className="space-y-8">
      <div>
        <h2 className={PAGE_TITLE}>{t("settingsPage.workspace.general.title")}</h2>
        <p className={PAGE_DESCRIPTION}>
          {canEdit
            ? t("settingsPage.workspace.general.subtitleManage")
            : t("settingsPage.workspace.general.subtitleView")}
        </p>
      </div>

      <div className="space-y-3">
        <div>
          <label htmlFor={nameId} className="text-xs font-medium text-primary">
            {t("settingsPage.workspace.general.nameLabel")}
          </label>
          <p
            id={hintId}
            className={overLimit ? "text-xs text-red mt-0.5" : "text-xs text-secondary/80 mt-0.5"}
          >
            {t("settingsPage.workspace.general.nameHint")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id={nameId}
            dir="auto"
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-label={t("settingsPage.workspace.general.nameLabel")}
            aria-describedby={hintId}
            aria-invalid={overLimit || undefined}
            disabled={!canEdit || saving}
            // Stops typing past the limit; an existing longer name is not cut.
            maxLength={WORKSPACE_NAME_MAX}
            className="h-[38px] w-[400px] max-w-full rounded-xl"
          />
          {canEdit && (
            <Button
              size="sm"
              onClick={() => void handleSave()}
              disabled={saving || !canSaveWorkspaceName(name, workspace.name)}
            >
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          )}
        </div>
      </div>

      <div className="space-y-3">
        <div>
          <p className="text-xs font-medium text-primary">
            {t("settingsPage.workspace.general.iconLabel")}
          </p>
          <p className="text-xs text-secondary/80 mt-0.5">
            {t("settingsPage.workspace.general.iconHint")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <MemberAvatar name={workspace.name} email={null} image={workspace.icon_url} size="lg" />
          {canEdit && (
            <>
              <input
                ref={iconInputRef}
                type="file"
                accept={WORKSPACE_ICON_INPUT_TYPES.join(",")}
                className="hidden"
                disabled={iconBusy !== null}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  // Cleared so choosing the same file again still reports it.
                  event.target.value = "";
                  if (file) void handleIconFile(file);
                }}
              />
              <Button
                ref={iconButtonRef}
                variant="outline"
                size="sm"
                onClick={() => iconInputRef.current?.click()}
                disabled={iconBusy !== null}
              >
                <Upload className="size-3.5" aria-hidden="true" />
                {t(
                  iconBusy === "upload"
                    ? "settingsPage.workspace.general.iconUploading"
                    : workspace.icon_url
                      ? "settingsPage.workspace.general.iconChange"
                      : "settingsPage.workspace.general.iconUpload"
                )}
              </Button>
              {workspace.icon_url && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleIconRemove()}
                  disabled={iconBusy !== null}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  {t("settingsPage.workspace.general.iconRemove")}
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      <div>
        <p className="text-xs font-medium text-primary">
          {t("settingsPage.workspace.general.roleLabel")}
        </p>
        <p className="text-xs text-secondary/80 mt-0.5">
          {t(`settingsPage.workspace.role.${workspace.role}`)}
        </p>
      </div>

      {showDiscoverySection && (
        <div className="space-y-4 border-t border-default/70 dark:border-default/60 pt-8">
          <div>
            <p className="text-xs font-medium text-primary">
              {t("settingsPage.workspace.general.discoveryTitle")}
            </p>
            <p className="text-xs text-secondary/80 mt-0.5 leading-relaxed">
              {t("settingsPage.workspace.general.discoverySubtitle")}
            </p>
          </div>

          {workDomain && (canEdit || isUserDomainDiscoverable) && (
            <div className="flex items-center justify-between gap-4">
              <RowText
                title={t("settingsPage.workspace.general.discoveryDomainLabel", {
                  domain: isolate(`@${workDomain}`),
                })}
                description={
                  ssoEnforced
                    ? t("settingsPage.workspace.general.discoverySsoEnforced")
                    : t("settingsPage.workspace.general.discoveryDescription", {
                        domain: isolate(`@${workDomain}`),
                      })
                }
              />
              <Toggle
                checked={isUserDomainDiscoverable}
                onChange={handleToggleWorkDomain}
                // Under SSO the domain can still be turned off, never on.
                disabled={!canEdit || discoverySaving || (ssoEnforced && !isUserDomainDiscoverable)}
                ariaLabel={t("settingsPage.workspace.general.discoveryDomainLabel", {
                  domain: isolate(`@${workDomain}`),
                })}
              />
            </div>
          )}

          {otherDiscoverableDomains.map((domain) => (
            <div key={domain} className="flex items-center justify-between gap-4">
              <RowText
                title={t("settingsPage.workspace.general.discoveryOtherDomain", {
                  domain: isolate(`@${domain}`),
                })}
                description={t("settingsPage.workspace.general.discoveryOtherDescription", {
                  domain: isolate(`@${domain}`),
                })}
              />
              {canEdit && (
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={t("settingsPage.workspace.general.discoveryDisableDomain", {
                    domain: isolate(`@${domain}`),
                  })}
                  onClick={() => handleRemoveDiscoverableDomain(domain)}
                  disabled={discoverySaving}
                >
                  {t("settingsPage.workspace.general.discoveryDisable")}
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      <EnterpriseConsoleRow workspace={workspace} />

      {canTransfer && (
        <div className={ROW_CLASS}>
          <RowText
            title={t("settingsPage.workspace.general.ownerTitle")}
            description={t("settingsPage.workspace.general.ownerDescription")}
          />
          <Button size="sm" onClick={onTransfer}>
            {t("workspaces.transfer.submit")}
          </Button>
        </div>
      )}

      {canDelete && (
        <div className={ROW_CLASS}>
          <RowText
            title={t("settingsPage.workspace.general.dangerTitle")}
            description={t("settingsPage.workspace.general.dangerDescription")}
          />
          <Button size="sm" variant="ghost" onClick={onDelete} className={DESTRUCTIVE_PILL}>
            <Trash2 className="size-3.5" aria-hidden="true" />
            {t("settingsPage.workspace.general.delete")}
          </Button>
        </div>
      )}

      {canLeave && (
        <div className={ROW_CLASS}>
          <RowText
            title={t("settingsPage.workspace.general.leaveTitle")}
            description={t("settingsPage.workspace.general.leaveDescription")}
          />
          <Button size="sm" variant="ghost" onClick={onLeave} className={DESTRUCTIVE_PILL}>
            <LogOut className="size-3.5 rtl:rotate-180" aria-hidden="true" />
            {t("settingsPage.workspace.general.leave")}
          </Button>
        </div>
      )}
    </div>
  );
}

function RowText({
  title,
  description,
}: {
  title: string;
  description: string;
}): React.ReactElement {
  return (
    <div className="min-w-0">
      <p className="text-xs font-medium text-primary">{title}</p>
      <p className="text-xs text-secondary/80 mt-0.5 leading-relaxed">{description}</p>
    </div>
  );
}
