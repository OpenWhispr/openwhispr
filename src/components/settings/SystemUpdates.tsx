import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSettingsStore } from "../../stores/settingsStore";
import { useUpdater } from "../../hooks/useUpdater";
import { useDialogs } from "../../hooks/useDialogs";
import { useToast } from "../ui/useToast";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "../ui/BidiInterpolatedText";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Download, RefreshCw } from "../icons";
import { SettingsPanel, SettingsPanelRow, SettingsRow, SectionHeader } from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";
import { KeepAlive } from "./KeepAlive";
import { updatePolicyMessageKey } from "../../utils/updatePolicyMessage";
import type { ReleaseNotes } from "../../types/electron";

const RELEASE_NOTE_TAGS = new Set([
  "p",
  "div",
  "ul",
  "ol",
  "li",
  "strong",
  "b",
  "em",
  "i",
  "code",
  "pre",
  "blockquote",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);
const SKIPPED_RELEASE_NOTE_TAGS = new Set(["script", "style", "noscript", "svg", "iframe"]);

function hasVisibleReleaseContent(node: React.ReactNode): boolean {
  if (typeof node === "string") return node.trim().length > 0;
  if (typeof node === "number") return true;
  if (Array.isArray(node)) return node.some(hasVisibleReleaseContent);
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return hasVisibleReleaseContent(node.props.children);
  }
  return false;
}

// Rebuilds the feed's HTML from an allowlist of tags, copying no attributes, so
// markup the feed carries can't run or load anything.
function renderReleaseNode(node: Node, key: number, insideLink = false): React.ReactNode {
  if (node.nodeName === "#text") return node.nodeValue;
  if (node.nodeType !== 1) return null;
  const tag = node.nodeName.toLowerCase();
  if (SKIPPED_RELEASE_NOTE_TAGS.has(tag)) return null;
  if (tag === "br") return <br key={key} />;
  if (tag === "a" && !insideLink) {
    const url = URL.parse((node as Element).getAttribute("href") ?? "");
    if (url?.protocol === "https:" || url?.protocol === "http:") {
      const children = Array.from(node.childNodes, (child, index) =>
        renderReleaseNode(child, index, true)
      );
      if (!hasVisibleReleaseContent(children)) return null;
      return (
        <a key={key} href={url.href} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      );
    }
  }
  const children = Array.from(node.childNodes, (child, index) =>
    renderReleaseNode(child, index, insideLink)
  );
  return RELEASE_NOTE_TAGS.has(tag) ? (
    React.createElement(tag, { key }, ...children)
  ) : (
    <React.Fragment key={key}>{children}</React.Fragment>
  );
}

function renderReleaseNotes(notes: ReleaseNotes | undefined): React.ReactNode[] | null {
  const html =
    typeof notes === "string"
      ? notes
      : Array.isArray(notes)
        ? notes
            .map((entry) => (typeof entry?.note === "string" ? `<div>${entry.note}</div>` : ""))
            .join("")
        : "";
  if (!html.trim()) return null;
  const body = new DOMParser().parseFromString(html, "text/html").body;
  const rendered = Array.from(body.childNodes, (child, index) => renderReleaseNode(child, index));
  return hasVisibleReleaseContent(rendered) ? rendered : null;
}

const SystemUpdates = React.memo(function SystemUpdates({
  showAlertDialog,
  showConfirmDialog,
}: {
  showAlertDialog: ReturnType<typeof useDialogs>["showAlertDialog"];
  showConfirmDialog: ReturnType<typeof useDialogs>["showConfirmDialog"];
}) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const autoUpdatesEnabled = useSettingsStore((s) => s.autoUpdatesEnabled);
  const setAutoUpdatesEnabled = useSettingsStore((s) => s.setAutoUpdatesEnabled);
  const [currentVersion, setCurrentVersion] = useState("");
  const {
    status: updateStatus,
    info: updateInfo,
    downloadProgress: updateDownloadProgress,
    isChecking: checkingForUpdates,
    isDownloading: downloadingUpdate,
    isInstalling: installInitiated,
    installStalled,
    consumeInstallStall,
    checkForUpdates,
    downloadUpdate,
    installUpdate: installUpdateAction,
    getAppVersion,
  } = useUpdater();
  const organizationManagesUpdates = updateStatus.updateMode === "it_managed";
  const updatePolicyUnavailable =
    updateStatus.policyReady === false && updateStatus.policyUnavailable === true;
  const updatePolicyPending = updateStatus.policyReady === false && !updatePolicyUnavailable;
  const updateToggleLocked =
    updatePolicyPending || updateStatus.updateMode === "always_on" || organizationManagesUpdates;
  const isUpdateAvailable =
    !updateStatus.isDevelopment && (updateStatus.updateAvailable || updateStatus.updateDownloaded);
  const notes = updateInfo?.releaseNotes;
  const releaseNotes = useMemo(() => renderReleaseNotes(notes), [notes]);
  const showUpdateDetails =
    !organizationManagesUpdates &&
    (isUpdateAvailable || updateStatus.updateDownloaded || !!releaseNotes);

  useEffect(() => {
    let mounted = true;
    const timer = setTimeout(async () => {
      if (!mounted) return;
      const version = await getAppVersion();
      if (version && mounted) setCurrentVersion(version);
    }, 100);
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, [getAppVersion]);

  // A stall raised while this section wasn't mounted (an install started
  // elsewhere, or here before Settings closed) is dropped; only one seen while
  // mounted alerts.
  useEffect(() => {
    consumeInstallStall();
  }, [consumeInstallStall]);

  useEffect(() => {
    if (!installStalled || !consumeInstallStall()) return;
    showAlertDialog({
      title: t("settingsPage.general.updates.dialogs.almostThere.title"),
      description: t("settingsPage.general.updates.dialogs.almostThere.description"),
    });
  }, [installStalled, consumeInstallStall, showAlertDialog, t]);

  return (
    <div>
      <SectionHeader title={t("settingsPage.general.updates.title")} />
      <SettingsPanel>
        <SettingsPanelRow>
          <SettingsRow
            label={t("settingsPage.general.updates.currentVersion")}
            description={
              organizationManagesUpdates
                ? t("settingsPage.general.updates.itManaged")
                : updateStatus.isDevelopment
                  ? t("settingsPage.general.updates.devMode")
                  : !updateStatus.isSupported
                    ? t("settingsPage.general.updates.managedByPackageManager")
                    : isUpdateAvailable
                      ? t("settingsPage.general.updates.newVersionAvailable")
                      : updatePolicyPending
                        ? t("settingsPage.general.updates.policyLoading")
                        : updatePolicyUnavailable
                          ? t("settingsPage.general.updates.policyUnavailable")
                          : t("settingsPage.general.updates.latestVersion")
            }
          >
            <div className="flex items-center gap-2.5">
              <span dir="ltr" className="text-xs tabular-nums text-secondary font-mono">
                {currentVersion || t("settingsPage.general.updates.versionPlaceholder")}
              </span>
              {organizationManagesUpdates ? (
                <Badge variant="outline">{t("settingsPage.general.updates.managedBadge")}</Badge>
              ) : updateStatus.isDevelopment ? (
                <Badge variant="warning">{t("settingsPage.general.updates.badges.dev")}</Badge>
              ) : isUpdateAvailable ? (
                <Badge variant="success">{t("settingsPage.general.updates.badges.update")}</Badge>
              ) : (
                <Badge variant="outline">{t("settingsPage.general.updates.badges.latest")}</Badge>
              )}
            </div>
          </SettingsRow>
        </SettingsPanelRow>

        {updateStatus.isSupported && (
          <SettingsPanelRow>
            <SettingsRow
              label={t("settingsPage.general.updates.automaticUpdates")}
              description={t(
                updatePolicyPending
                  ? "settingsPage.general.updates.policyLoading"
                  : updateToggleLocked
                    ? "settingsPage.general.updates.managedByOrganization"
                    : "settingsPage.general.updates.automaticUpdatesDescription"
              )}
            >
              <Toggle
                ariaLabel={t("settingsPage.general.updates.automaticUpdates")}
                checked={updateStatus.effectiveAutoUpdatesEnabled ?? autoUpdatesEnabled}
                onChange={setAutoUpdatesEnabled}
                disabled={updateToggleLocked}
              />
            </SettingsRow>
          </SettingsPanelRow>
        )}

        {showUpdateDetails && (
          <SettingsPanelRow>
            <div className="space-y-2.5">
              {isUpdateAvailable && !updateStatus.updateDownloaded && (
                <div className="space-y-2">
                  <Button
                    onClick={async () => {
                      try {
                        await downloadUpdate();
                      } catch (error) {
                        const policyMessage = updatePolicyMessageKey(error);
                        if (policyMessage) {
                          toast({ title: t(policyMessage) });
                          return;
                        }
                        showAlertDialog({
                          title: t("settingsPage.general.updates.dialogs.downloadFailed.title"),
                          description: t(
                            "settingsPage.general.updates.dialogs.downloadFailed.description"
                          ),
                        });
                      }
                    }}
                    disabled={downloadingUpdate}
                    variant="success"
                    className="w-full"
                    size="sm"
                  >
                    <Download
                      size={13}
                      className={`me-1.5 ${downloadingUpdate ? "animate-pulse" : ""}`}
                    />
                    {downloadingUpdate
                      ? t("settingsPage.general.updates.downloading", {
                          progress: Math.round(updateDownloadProgress),
                        })
                      : t("settingsPage.general.updates.downloadUpdate", {
                          version: updateInfo?.version || "",
                        })}
                  </Button>
                  {downloadingUpdate && (
                    <div className="h-1 w-full overflow-hidden rounded-full bg-surface-secondary/50">
                      <div
                        className="h-full bg-green-solid transition-[width] duration-200 rounded-full"
                        style={{ width: `${Math.min(100, Math.max(0, updateDownloadProgress))}%` }}
                      />
                    </div>
                  )}
                </div>
              )}

              {updateStatus.updateDownloaded && (
                <Button
                  onClick={() => {
                    showConfirmDialog({
                      title: t("settingsPage.general.updates.dialogs.installUpdate.title"),
                      description: t(
                        "settingsPage.general.updates.dialogs.installUpdate.description",
                        { version: updateInfo?.version || "" }
                      ),
                      confirmText: t(
                        "settingsPage.general.updates.dialogs.installUpdate.confirmText"
                      ),
                      onConfirm: async () => {
                        try {
                          await installUpdateAction();
                        } catch (error) {
                          const policyMessage = updatePolicyMessageKey(error);
                          if (policyMessage) {
                            toast({ title: t(policyMessage) });
                            return;
                          }
                          showAlertDialog({
                            title: t("settingsPage.general.updates.dialogs.installFailed.title"),
                            description: t(
                              "settingsPage.general.updates.dialogs.installFailed.description"
                            ),
                          });
                        }
                      },
                    });
                  }}
                  disabled={installInitiated}
                  className="w-full"
                  size="sm"
                >
                  <RefreshCw
                    size={14}
                    className={`me-2 ${installInitiated ? "animate-spin" : ""}`}
                  />
                  {installInitiated
                    ? t("settingsPage.general.updates.restarting")
                    : t("settingsPage.general.updates.installAndRestart")}
                </Button>
              )}
            </div>

            {releaseNotes && (
              <div className="mt-4 pt-4 border-t border-default/70">
                <p className="text-xs font-medium text-secondary uppercase tracking-wider mb-2">
                  <BidiInterpolatedText
                    text={t("settingsPage.general.updates.whatsNew", { version: BIDI_VALUE_TOKEN })}
                    value={updateInfo?.version}
                  />
                </p>
                <div className="text-xs text-secondary break-words [&_ul]:list-disc [&_ul]:ps-4 [&_ul]:space-y-1 [&_ol]:list-decimal [&_ol]:ps-4 [&_ol]:space-y-1 [&_li]:ps-1 [&_p]:mb-2 [&_p:last-child]:mb-0 [&_a]:text-brand [&_a]:underline [&_h1]:text-xs [&_h1]:font-semibold [&_h1]:text-primary [&_h1]:mb-1.5 [&_h2]:text-xs [&_h2]:font-semibold [&_h2]:text-primary [&_h2]:mb-1.5 [&_h3]:text-xs [&_h3]:font-medium [&_h3]:text-primary [&_h3]:mb-1 [&_h4]:font-medium [&_h4]:text-primary [&_h4]:mb-1 [&_h5]:font-medium [&_h5]:text-primary [&_h5]:mb-1 [&_h6]:font-medium [&_h6]:text-primary [&_h6]:mb-1 [&_blockquote]:border-s-2 [&_blockquote]:border-default [&_blockquote]:ps-2.5 [&_blockquote]:my-1.5 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-surface-secondary [&_pre]:p-2 [&_pre]:my-1.5 [&_code]:font-mono [&_code]:text-[11px] [&>div+div]:mt-3">
                  {releaseNotes}
                </div>
              </div>
            )}
          </SettingsPanelRow>
        )}
      </SettingsPanel>
      {organizationManagesUpdates && updateStatus.stagedUpdate && (
        <p role="status" className="mt-3 text-xs text-amber">
          {t("settingsPage.general.updates.stagedBeforePolicy")}
        </p>
      )}
      <div className="mt-5 flex justify-end">
        <Button
          onClick={async () => {
            try {
              const result = await checkForUpdates();
              const policyMessage = updatePolicyMessageKey(result);
              if (policyMessage) {
                toast({ title: t(policyMessage) });
              } else if (result && !result.updateAvailable) {
                toast({
                  title: t("settingsPage.general.updates.dialogs.noUpdates.title"),
                  description: t("settingsPage.general.updates.dialogs.noUpdates.description"),
                });
              }
            } catch {
              showAlertDialog({
                title: t("settingsPage.general.updates.dialogs.checkFailed.title"),
                description: t("settingsPage.general.updates.dialogs.checkFailed.description"),
              });
            }
          }}
          disabled={
            checkingForUpdates ||
            updatePolicyPending ||
            (!organizationManagesUpdates &&
              (updateStatus.isDevelopment || !updateStatus.isSupported))
          }
          variant="outline"
          size="sm"
        >
          <RefreshCw size={13} className={`me-1.5 ${checkingForUpdates ? "animate-spin" : ""}`} />
          {checkingForUpdates
            ? t("settingsPage.general.updates.checking")
            : t("settingsPage.general.updates.checkForUpdates")}
        </Button>
      </div>
    </div>
  );
});

export default function SystemUpdatesKeepAlive({
  active,
  showAlertDialog,
  showConfirmDialog,
}: {
  active: boolean;
  showAlertDialog: ReturnType<typeof useDialogs>["showAlertDialog"];
  showConfirmDialog: ReturnType<typeof useDialogs>["showConfirmDialog"];
}) {
  return (
    <KeepAlive active={active}>
      <SystemUpdates showAlertDialog={showAlertDialog} showConfirmDialog={showConfirmDialog} />
    </KeepAlive>
  );
}
