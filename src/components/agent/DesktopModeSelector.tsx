import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ExternalLink,
  Eye,
  LocateFixed,
  Lock,
  Monitor,
  MousePointerClick,
  Play,
  Sparkles,
  Trash2,
  Zap,
} from "../icons";
import { cn } from "../lib/utils";
import { ControlCalibration } from "../ControlCalibration";
import { WindowsControlWarning } from "../WindowsControlWarning";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { isDesktopControlReleaseEnabled } from "../../config/desktopControlRelease";
import type { DesktopControlMode, DesktopSavedRoutine } from "../../types/desktopAgent";
import {
  DESKTOP_CONTROL_MODES,
  hydrateDesktopMode,
  useDesktopModeStore,
} from "../../stores/desktopModeStore";
import { subscribeAuthBoundary } from "../../lib/authRequestContext";
import { getCachedPlatform } from "../../utils/platform";
import { openProviderSettings } from "../../utils/describeProviderError";
import {
  resolveChatStreamingInference,
  resolveDictationAgentVisionInference,
} from "../../helpers/dictationAgentInference";
import { usePolicySnapshot } from "../../hooks/usePolicy";
import { useRegistryVersion } from "../../hooks/useRegistryVersion";
import { useDesktopModeSelection } from "./useDesktopModeSelection";
import { getLocalModel } from "../../models/ModelRegistry";
import { localToolSupport } from "../../models/localToolSupport";
import { useEnterpriseIdentityStore } from "../../stores/enterpriseIdentityStore";
import { isDesktopControlAllowed, isLlmSelectionAllowed } from "../../stores/policyRules";
import { selectPolicyEffectiveSettings, useSettingsStore } from "../../stores/settingsStore";

const MODEL_GUIDANCE = {
  unsupported: "agentWindow.desktopModes.modelUnsupported",
  experimental: "agentWindow.desktopModes.modelExperimental",
  capable: "agentWindow.desktopModes.modelTools",
  blocked: "common.policyAiProcessingRestricted",
  missing: "agentWindow.call.setup.reasons.brain-not-downloaded",
  missingChat: "chat.localModelMissing",
} as const;

function ModeIcon({ mode, size = 13 }: { mode: DesktopControlMode; size?: number }): ReactElement {
  switch (mode) {
    case "guide":
      return <LocateFixed size={size} className="shrink-0" />;
    case "preview":
      return <Eye size={size} className="shrink-0" />;
    case "background":
      return <Monitor size={size} className="shrink-0" />;
    case "control":
      return <MousePointerClick size={size} className="shrink-0" />;
    case "assist":
    default:
      return <Sparkles size={size} className="shrink-0" />;
  }
}

interface RunningAppOption {
  name: string;
  bundleId?: string | null;
}

/**
 * Compact header mode selector allowing users to switch OpenWhispr between
 * `assist`, `guide`, `preview`, `background`, and `control` modes, lock Background
 * mode to a specific running app, and grant macOS Accessibility / Screen Recording
 * permissions in one click when needed.
 */
interface DesktopModeSelectorProps {
  canPrewarm?: boolean;
  busy?: boolean;
  imageSupport: (provider: string | undefined) => boolean;
  hasScreenContext?: boolean;
  onRoutineNotice?: (
    notice:
      | "agentWindow.desktopRoutineIncomplete"
      | "agentWindow.desktopRoutineFailed"
      | "agentWindow.desktopRoutineSharingDisabled"
      | "agentWindow.desktopRoutineModeChanged"
      | "agentWindow.desktopPausedForUser"
  ) => void;
}

export function DesktopModeSelector(props: DesktopModeSelectorProps): ReactElement | null {
  if (!isDesktopControlReleaseEnabled()) return null;
  return <DesktopModeSelectorInner {...props} />;
}

function DesktopModeSelectorInner({
  canPrewarm = false,
  busy = false,
  onRoutineNotice,
  imageSupport,
  hasScreenContext = false,
}: DesktopModeSelectorProps): ReactElement {
  const { t } = useTranslation();
  const policy = usePolicySnapshot();
  useRegistryVersion();
  // Managed routes can change independently of personal settings.
  useEnterpriseIdentityStore(
    useShallow((s) => [s.config, s.status, s.managedScopes, s.enforcedScopes])
  );
  const localModel = useSettingsStore(
    useShallow((state) => {
      const settings = selectPolicyEffectiveSettings(state, policy);
      const { config } = resolveChatStreamingInference(settings, {
        inferenceScope: "dictationAgent",
        hasScreenContext,
        isProviderImageWired: imageSupport,
      });
      if (config.mode !== "local") return null;
      if (!isDesktopControlAllowed(policy) || !isLlmSelectionAllowed(policy, config))
        return { tier: "blocked" } as const;
      const chat = config.scope === "chatIntelligence";
      // Desktop actions can request a crop later. The engine checks the
      // selected vision provider even on a turn with no attachment.
      const vision =
        chat || !settings.voiceAgentScreenContext
          ? null
          : resolveDictationAgentVisionInference(settings, { isSignedIn: !!settings.isSignedIn });
      const needsVision =
        vision?.active && vision.mode !== "openwhispr" && !imageSupport(vision.config.provider);
      const tier = config.model
        ? localToolSupport(config.model, getLocalModel(config.model)?.supportsTools).tier
        : chat
          ? "missingChat"
          : "missing";
      return {
        tier,
        model: config.model,
        disableThinking: config.disableThinking,
        visionOverride: vision?.active,
        target: chat ? "agentMode" : "dictationAgent",
        screenNotice: needsVision
          ? "finishSetup.prereq.needsVisionTitle"
          : settings.voiceAgentScreenContext
            ? undefined
            : settings.useDictationAgent
              ? "agentWindow.desktopModes.screenOff"
              : "agentWindow.desktopModes.enableAssistantScreen",
      } as const;
    })
  );
  const mode = useDesktopModeStore((s) => s.mode);
  const scopedApp = useDesktopModeStore((s) => s.scopedApp);
  const hydrated = useDesktopModeStore((s) => s.hydrated);
  const modeRevision = useDesktopModeStore((s) => s.modeRevision);
  const [open, setOpen] = useState(false);
  const [runningApps, setRunningApps] = useState<RunningAppOption[]>([]);
  const [savedRoutines, setSavedRoutines] = useState<DesktopSavedRoutine[]>([]);
  const [missingAccessibility, setMissingAccessibility] = useState(false);
  const [missingScreenRecording, setMissingScreenRecording] = useState(false);
  const reqRef = useRef(0);
  const platform = getCachedPlatform();
  const isMac = platform === "darwin";

  const replayRoutine = async (id: string) => {
    const desktop = window.electronAPI?.desktopAgent;
    const failed = () => onRoutineNotice?.("agentWindow.desktopRoutineFailed");
    try {
      // Dispatch both from this gesture. Waiting for reset before dispatching
      // could enqueue new work after Stop or after the window closes.
      void desktop?.resetKillswitch?.().catch(() => {});
      const result = await desktop?.replayRoutine?.({
        idOrName: id,
        modeRevision,
        mode,
        ...(scopedApp ? { scopedApp } : {}),
      });
      if (result?.pendingApproval) {
        const resolution = await desktop?.waitForApproval?.({
          approvalId: result.pendingApproval.approvalId,
        });
        if (resolution?.status === "cancelled") return;
        if (!resolution?.ok) return failed();
        if (result.remainingSteps) onRoutineNotice?.("agentWindow.desktopRoutineIncomplete");
      } else if (result?.status === "stopped") {
        if (result.reason === "screen_sharing_disabled")
          onRoutineNotice?.("agentWindow.desktopRoutineSharingDisabled");
        else if (result.reason === "mode_changed")
          onRoutineNotice?.("agentWindow.desktopRoutineModeChanged");
        else if (result.reason === "killswitch_active")
          onRoutineNotice?.("agentWindow.desktopPausedForUser");
        else failed();
      } else if (!result?.ok && result?.status !== "aborted") {
        failed();
      }
    } catch {
      failed();
    }
  };

  useEffect(() => {
    if (!hydrated) {
      void hydrateDesktopMode();
    }
  }, [hydrated]);

  useEffect(
    () =>
      subscribeAuthBoundary(() => {
        reqRef.current += 1;
        setOpen(false);
        setRunningApps([]);
        setSavedRoutines([]);
      }),
    []
  );

  const refreshMenuContext = useCallback(
    async (targetMode: DesktopControlMode) => {
      const reqId = ++reqRef.current;
      const api = window.electronAPI;

      if (isMac && targetMode !== "assist") {
        const [axTrusted, screenAccess] = await Promise.all([
          api?.checkAccessibilityTrusted
            ? api.checkAccessibilityTrusted().catch(() => true)
            : api?.checkAccessibilityPermission
              ? api.checkAccessibilityPermission(true).catch(() => true)
              : Promise.resolve(true),
          targetMode === "background" || !api?.checkScreenRecordingAccess
            ? Promise.resolve({ granted: true })
            : api.checkScreenRecordingAccess().catch(() => ({ granted: true })),
        ]);
        if (reqId === reqRef.current) {
          setMissingAccessibility(axTrusted === false);
          setMissingScreenRecording(screenAccess?.granted === false);
        }
      } else if (reqId === reqRef.current) {
        setMissingAccessibility(false);
        setMissingScreenRecording(false);
      }

      if (
        (targetMode === "background" || Boolean(useDesktopModeStore.getState().scopedApp)) &&
        api?.desktopAgent?.listRunningApps
      ) {
        const res = await api.desktopAgent.listRunningApps().catch(() => null);
        if (reqId === reqRef.current && Array.isArray(res?.apps)) {
          setRunningApps(res.apps);
        }
      }

      if (targetMode !== "assist" && api?.desktopAgent?.listRoutines) {
        const routinesRes = await api.desktopAgent.listRoutines().catch(() => null);
        if (reqId === reqRef.current && Array.isArray(routinesRes?.routines)) {
          setSavedRoutines(routinesRes.routines);
        }
      } else if (reqId === reqRef.current && targetMode === "assist") {
        setSavedRoutines([]);
      }
    },
    [isMac]
  );

  useEffect(() => {
    void refreshMenuContext(mode);
  }, [mode, refreshMenuContext]);

  const activeLabel = t(`agentWindow.desktopModes.${mode}.label`);
  const tools = localModel?.tier === "capable" || localModel?.tier === "experimental";
  const screenNotice = tools ? localModel.screenNotice : undefined;
  const windowsLocal = tools && platform === "win32" && !screenNotice;
  const candidate = windowsLocal ? getLocalModel(localModel.model) : undefined;
  const eligibleModel = candidate && !candidate.legacy ? candidate.id : undefined;
  const testModel = open ? eligibleModel : undefined;
  const [checked, setChecked] = useState<{ model: string; downloaded: boolean }>();
  useEffect(() => {
    setChecked(undefined);
    if (!testModel) return;
    let active = true;
    void window.electronAPI
      ?.modelCheck?.(testModel)
      .then((downloaded) => {
        if (active) setChecked({ model: testModel, downloaded });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [testModel]);
  const downloaded = checked && checked.model === testModel ? checked.downloaded : undefined;
  const selectMode = useDesktopModeSelection(
    busy,
    canPrewarm && !hasScreenContext && !localModel?.visionOverride && downloaded !== false
      ? eligibleModel
      : undefined,
    localModel?.disableThinking
  );
  const modelTier =
    downloaded === false
      ? localModel?.target === "agentMode"
        ? "missingChat"
        : "missing"
      : localModel?.tier;
  const unavailable =
    mode !== "assist" && modelTier && (!tools || !!screenNotice || downloaded === false);
  const performanceNotice =
    windowsLocal && mode !== "assist" && !unavailable
      ? `${t("models.computerControl.windowsTitle")}. ${t("models.computerControl.windowsHint")}`
      : undefined;
  const chipLabel = unavailable
    ? t("agentWindow.desktopModes.modelUnavailable")
    : scopedApp
      ? `${activeLabel} · ${scopedApp}`
      : activeLabel;
  const description = unavailable
    ? t(screenNotice ?? MODEL_GUIDANCE[modelTier])
    : t(`agentWindow.desktopModes.${mode}.description`);
  const chipTitle = scopedApp
    ? `${description} (${t("agentWindow.desktopModes.scopedTo", { app: scopedApp })})`
    : description;
  const needsPermission =
    isMac && mode !== "assist" && (missingAccessibility || missingScreenRecording);
  const showTargetApps = mode === "background" || Boolean(scopedApp);
  const appOptions: RunningAppOption[] =
    scopedApp && !runningApps.some((a) => a.name.toLowerCase() === scopedApp.toLowerCase())
      ? [{ name: scopedApp }, ...runningApps]
      : runningApps;

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          void refreshMenuContext(mode);
        }
      }}
    >
      <DropdownMenuTrigger
        data-desktop-mode-trigger={mode}
        aria-label={t("agentWindow.desktopModes.ariaLabel", { mode: chipLabel })}
        aria-description={performanceNotice}
        title={performanceNotice ? `${chipTitle}\n${performanceNotice}` : chipTitle}
        className={cn(
          "flex h-7 min-w-0 shrink items-center gap-1 overflow-hidden rounded-full border border-default bg-surface-secondary px-2 text-xs text-secondary transition-colors hover:text-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-focus/40",
          mode === "control" &&
            !unavailable &&
            "border-brand-solid/45 bg-brand-solid/10 text-primary",
          mode === "background" && "border-brand-solid/35 text-primary",
          mode === "guide" && "border-brand-solid/30 text-primary",
          mode === "preview" && "border-default text-primary"
        )}
      >
        {!unavailable &&
          (scopedApp ? (
            <Lock size={12} className="shrink-0" />
          ) : (
            <ModeIcon mode={mode} size={12} />
          ))}
        {(needsPermission || unavailable || performanceNotice) && (
          <AlertTriangle
            size={11}
            data-desktop-mode-permission-indicator={needsPermission || undefined}
            className="shrink-0 text-amber"
          />
        )}
        <span className="min-w-0 max-w-28 truncate font-medium">{chipLabel}</span>
        <ChevronDown size={11} className="shrink-0 opacity-70" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="agent-chat-scroll max-h-88 w-72 overflow-y-auto">
        <DropdownMenuLabel className="text-xs text-secondary">
          {t("agentWindow.desktopModes.menuTitle")}
        </DropdownMenuLabel>

        {localModel && modelTier && (
          <div
            data-desktop-model={modelTier}
            className="mx-1.5 mb-1.5 space-y-1.5 rounded-lg border border-default bg-surface-secondary p-2 text-xs"
          >
            {windowsLocal && downloaded !== false && <WindowsControlWarning compact />}
            {screenNotice && (
              <>
                <p className="leading-snug text-primary">{t(screenNotice)}</p>
                <DropdownMenuItem
                  data-desktop-screen-settings
                  onSelect={() => openProviderSettings("dictationAgent")}
                  className="mb-1 justify-between px-1 py-1 text-xs font-medium text-brand-solid"
                >
                  {t("providerErrors.openSettings")}
                  <ExternalLink size={11} />
                </DropdownMenuItem>
              </>
            )}
            <p className="leading-snug text-primary">{t(MODEL_GUIDANCE[modelTier])}</p>
            {downloaded && windowsLocal && (
              <ControlCalibration
                key={`${localModel.target}:${localModel.model}`}
                model={localModel.model}
                scope={localModel.target === "agentMode" ? "chatIntelligence" : "dictationAgent"}
                menu
              />
            )}
            {localModel.tier !== "blocked" && (
              <DropdownMenuItem
                data-desktop-model-settings
                onSelect={() => openProviderSettings(localModel.target)}
                className="mt-1 justify-between px-1 py-1 text-xs font-medium text-brand-solid"
              >
                {t("agentWindow.desktopModes.viewRecommendedModels")}
                <ExternalLink size={11} />
              </DropdownMenuItem>
            )}
          </div>
        )}

        {needsPermission && (
          <div
            data-desktop-permissions-banner="true"
            className="mx-1.5 mb-1.5 rounded-lg border border-amber bg-amber-surface p-2 text-xs"
          >
            <p className="mb-1.5 flex items-center gap-1.5 font-medium text-primary">
              <AlertTriangle size={12} className="shrink-0 text-amber" />
              <span>
                {t("agentWindow.desktopModes.permissionsRequired", { mode: activeLabel })}
              </span>
            </p>
            <div className="flex flex-col gap-1">
              {missingAccessibility && (
                <button
                  type="button"
                  data-grant-accessibility="true"
                  onClick={() => {
                    void window.electronAPI?.openAccessibilitySettings?.();
                  }}
                  className="flex items-center justify-between rounded-md bg-surface-primary px-2 py-1 text-left text-[11px] font-medium text-primary transition-colors hover:bg-surface-secondary"
                >
                  <span>{t("agentWindow.desktopModes.grantAccessibility")}</span>
                  <ExternalLink size={11} className="shrink-0 text-secondary" />
                </button>
              )}
              {missingScreenRecording && (
                <button
                  type="button"
                  data-grant-screen-recording="true"
                  onClick={() => {
                    void window.electronAPI?.openScreenRecordingSettings?.();
                  }}
                  className="flex items-center justify-between rounded-md bg-surface-primary px-2 py-1 text-left text-[11px] font-medium text-primary transition-colors hover:bg-surface-secondary"
                >
                  <span>{t("agentWindow.desktopModes.grantScreenRecording")}</span>
                  <ExternalLink size={11} className="shrink-0 text-secondary" />
                </button>
              )}
            </div>
          </div>
        )}

        {DESKTOP_CONTROL_MODES.map((candidate) => {
          const isSelected = candidate === mode;
          return (
            <DropdownMenuItem
              key={candidate}
              data-desktop-mode-option={candidate}
              onSelect={(event) => {
                if (candidate === "background" && mode !== "background") {
                  event.preventDefault();
                }
                selectMode(candidate);
              }}
              className="flex items-start gap-2.5 py-1.5"
            >
              <span className="mt-0.5 text-secondary">
                <ModeIcon mode={candidate} size={13} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[13px] font-medium text-primary">
                    {t(`agentWindow.desktopModes.${candidate}.label`)}
                  </span>
                  {isSelected && <Check size={13} className="shrink-0 text-brand-solid" />}
                </div>
                <p className="text-[11px] leading-snug text-secondary">
                  {t(`agentWindow.desktopModes.${candidate}.description`)}
                </p>
              </div>
            </DropdownMenuItem>
          );
        })}

        {showTargetApps && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="flex items-center gap-1.5 text-xs text-secondary">
              <Lock size={11} className="shrink-0" />
              <span>{t("agentWindow.desktopModes.targetAppSection")}</span>
            </DropdownMenuLabel>
            <DropdownMenuItem
              data-desktop-scope-option=""
              onSelect={() => selectMode(mode, null)}
              className="flex items-center justify-between gap-2 py-1.5 text-xs"
            >
              <span className="truncate text-secondary">
                {t("agentWindow.desktopModes.allApps")}
              </span>
              {!scopedApp && mode === "background" && (
                <Check size={12} className="shrink-0 text-brand-solid" />
              )}
            </DropdownMenuItem>
            {appOptions.map((app) => {
              const isLocked =
                Boolean(scopedApp) && scopedApp!.toLowerCase() === app.name.toLowerCase();
              return (
                <DropdownMenuItem
                  key={app.bundleId || app.name}
                  data-desktop-scope-option={app.name}
                  onSelect={() => selectMode(mode, app.name)}
                  className="flex items-center justify-between gap-2 py-1.5 text-xs"
                >
                  <span dir="auto" className="truncate font-medium text-primary">
                    {app.name}
                  </span>
                  {isLocked && <Check size={12} className="shrink-0 text-brand-solid" />}
                </DropdownMenuItem>
              );
            })}
          </>
        )}

        {mode !== "assist" && savedRoutines.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="flex items-center gap-1.5 text-xs text-secondary">
              <Zap size={11} className="shrink-0" />
              <span>{t("agentWindow.desktopModes.savedRoutinesSection")}</span>
            </DropdownMenuLabel>
            <div className="flex flex-col gap-0.5 px-1 pb-1" data-desktop-saved-routines="true">
              {savedRoutines.slice(0, 6).map((routine) => {
                const canDirectRun = (routine.parameters?.length ?? 0) === 0;
                return (
                  <div
                    key={routine.id}
                    data-desktop-routine-item={routine.id}
                    className="flex items-center justify-between gap-1.5 rounded-md px-2 py-1 text-xs hover:bg-surface-secondary"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1">
                        <span dir="auto" className="truncate font-medium text-primary">
                          {routine.name}
                        </span>
                        {routine.scopedApp && (
                          <span className="shrink-0 text-[10px] text-secondary">
                            · {routine.scopedApp}
                          </span>
                        )}
                      </div>
                      {!canDirectRun && (
                        <span className="block truncate text-[10px] text-secondary">
                          {routine.parameters.map((p) => `{{${p}}}`).join(", ")}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {canDirectRun && (
                        <button
                          type="button"
                          data-run-routine={routine.id}
                          aria-label={t("agentWindow.desktopModes.runRoutine", {
                            name: routine.name,
                          })}
                          title={t("agentWindow.desktopModes.runRoutine", { name: routine.name })}
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpen(false);
                            void replayRoutine(routine.id);
                          }}
                          className="flex h-6 w-6 items-center justify-center rounded text-secondary transition-colors hover:bg-surface-primary hover:text-primary"
                        >
                          <Play size={11} />
                        </button>
                      )}
                      <button
                        type="button"
                        data-delete-routine={routine.id}
                        aria-label={t("agentWindow.desktopModes.deleteRoutine", {
                          name: routine.name,
                        })}
                        title={t("agentWindow.desktopModes.deleteRoutine", { name: routine.name })}
                        onClick={(e) => {
                          e.stopPropagation();
                          void window.electronAPI?.desktopAgent
                            ?.deleteRoutine?.({ id: routine.id, modeRevision })
                            .then((res) => {
                              if (res?.ok) {
                                setSavedRoutines((prev) => prev.filter((r) => r.id !== routine.id));
                              }
                            })
                            .catch(() => null);
                        }}
                        className="flex h-6 w-6 items-center justify-center rounded text-secondary transition-colors hover:bg-surface-primary hover:text-danger"
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
