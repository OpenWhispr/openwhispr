import React, { useState, useEffect, useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { SETTINGS_SELECT_CLASS, SettingsPanelRow, SettingsRow } from "./SettingsSection";
import { Button } from "./button";
import { RefreshCw } from "../icons";
import { isBuiltInMicrophone } from "../../utils/audioDeviceUtils";
import {
  CHROMIUM_ALIAS_DEVICE_IDS,
  resolveSystemDefaultMicDevice,
} from "../../helpers/microphoneSelection";
import { resolveMicDeviceSelection } from "../../helpers/micDeviceSelection";
import { MIC_WARM_HOLD_CHOICES } from "../../stores/settingsStore";

interface AudioDevice {
  kind: "audioinput";
  deviceId: string;
  label: string;
  isBuiltIn: boolean;
}

interface MicrophoneSettingsProps {
  microphoneSelectionMode: "system" | "built-in" | "specific";
  selectedMicDeviceId: string;
  selectedMicDeviceLabel: string;
  micWarmHoldSeconds: number;
  onSelectionModeChange: (mode: "system" | "built-in" | "specific") => void;
  onDeviceSelect: (deviceId: string, label: string) => void;
  onMicWarmHoldSecondsChange: (seconds: number) => void;
  onOpenPermissions?: () => void;
  /** Optional SettingsPanelRow elements rendered between Microphone and Keep Microphone Warm. */
  children?: React.ReactNode;
}

export const MicrophoneSettings: React.FC<MicrophoneSettingsProps> = ({
  microphoneSelectionMode,
  selectedMicDeviceId,
  selectedMicDeviceLabel,
  micWarmHoldSeconds,
  onSelectionModeChange,
  onDeviceSelect,
  onMicWarmHoldSecondsChange,
  onOpenPermissions,
  children,
}) => {
  const { t } = useTranslation();
  const inputLabelId = React.useId();
  const warmHoldId = React.useId();
  const [devices, setDevices] = useState<AudioDevice[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [systemDefaultLabel, setSystemDefaultLabel] = useState("");
  const loadRequest = useRef(0);
  const selectionRef = useRef({
    selectedMicDeviceId,
    selectedMicDeviceLabel,
    onDeviceSelect,
  });
  selectionRef.current = {
    selectedMicDeviceId,
    selectedMicDeviceLabel,
    onDeviceSelect,
  };

  const loadDevices = useCallback(async () => {
    const request = ++loadRequest.current;
    setIsLoading(true);
    setError(null);

    try {
      // Acquiring the mic just to read labels interrupts other audio (pauses
      // music on macOS), so only do it when labels or real device IDs are missing.
      let allDevices = await navigator.mediaDevices.enumerateDevices();
      if (request !== loadRequest.current) return;
      const hasLabeledDevice = allDevices.some(
        (d) => d.kind === "audioinput" && Boolean(d.deviceId) && Boolean(d.label)
      );
      if (!hasLabeledDevice) {
        const access = await window.electronAPI?.requestMicrophoneAccess?.();
        if (request !== loadRequest.current) return;
        if (access?.granted === false) {
          setError(t("microphoneSettings.errors.unableToAccess"));
          return;
        }
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());
        if (request !== loadRequest.current) return;
        allDevices = await navigator.mediaDevices.enumerateDevices();
      }

      const audioInputs = allDevices
        .filter((d) => d.kind === "audioinput")
        .map((d) => ({
          kind: "audioinput" as const,
          deviceId: d.deviceId,
          label: d.label || `Microphone ${d.deviceId.slice(0, 8)}`,
          isBuiltIn: isBuiltInMicrophone(d.label),
        }));

      if (request !== loadRequest.current) return;
      setDevices(audioInputs);
      const nativeDefault = await window.electronAPI?.getSystemDefaultMicrophone?.();
      if (request !== loadRequest.current) return;
      const resolvedDefault = resolveSystemDefaultMicDevice(audioInputs, nativeDefault);
      setSystemDefaultLabel(nativeDefault?.name || resolvedDefault.device?.label || "");
      const {
        selectedMicDeviceId: currentId,
        selectedMicDeviceLabel: currentLabel,
        onDeviceSelect: selectDevice,
      } = selectionRef.current;
      const resolvedSelection = resolveMicDeviceSelection(audioInputs, currentId, currentLabel);
      if (
        resolvedSelection.device &&
        resolvedSelection.device.deviceId &&
        !CHROMIUM_ALIAS_DEVICE_IDS.has(resolvedSelection.device.deviceId) &&
        (resolvedSelection.status === "remapped" || !currentLabel)
      ) {
        selectDevice(resolvedSelection.device.deviceId, resolvedSelection.device.label);
      }
    } catch {
      if (request === loadRequest.current) setError(t("microphoneSettings.errors.unableToAccess"));
    } finally {
      if (request === loadRequest.current) setIsLoading(false);
    }
  }, [t]);

  useEffect(() => {
    loadDevices();

    const handleDeviceChange = () => loadDevices();
    navigator.mediaDevices.addEventListener("devicechange", handleDeviceChange);

    const requests = loadRequest;
    return () => {
      requests.current++;
      navigator.mediaDevices.removeEventListener("devicechange", handleDeviceChange);
    };
  }, [loadDevices]);

  const selectableDevices = devices.filter(
    (device) => Boolean(device.deviceId) && !CHROMIUM_ALIAS_DEVICE_IDS.has(device.deviceId)
  );
  const builtInDevice = selectableDevices.find((d) => d.isBuiltIn);
  const hasValidSpecificId =
    Boolean(selectedMicDeviceId) && !CHROMIUM_ALIAS_DEVICE_IDS.has(selectedMicDeviceId);

  useEffect(() => {
    if (microphoneSelectionMode === "specific" && !hasValidSpecificId) {
      onSelectionModeChange("system");
    }
  }, [microphoneSelectionMode, hasValidSpecificId, onSelectionModeChange]);

  const builtInSuffix = t("microphoneSettings.builtIn");
  const hasBuiltInLabel = (label: string) =>
    /\s*\(built[ -]?in\)\s*$/i.test(label) ||
    (builtInSuffix.length > 0 && label.trimEnd().endsWith(builtInSuffix));
  const selectorValue =
    microphoneSelectionMode === "system" ||
    (microphoneSelectionMode === "specific" && !hasValidSpecificId)
      ? "__system__"
      : microphoneSelectionMode === "built-in"
        ? "__built-in__"
        : selectedMicDeviceId;

  const activeDevice =
    microphoneSelectionMode === "specific" && hasValidSpecificId
      ? selectableDevices.find((device) => device.deviceId === selectedMicDeviceId)
      : undefined;
  const isDisconnectedSpecific =
    microphoneSelectionMode === "specific" &&
    hasValidSpecificId &&
    !activeDevice &&
    devices.length > 0;
  const resolvedDeviceName =
    microphoneSelectionMode === "system" ||
    (microphoneSelectionMode === "specific" && !hasValidSpecificId)
      ? systemDefaultLabel
      : microphoneSelectionMode === "built-in"
        ? builtInDevice?.label || ""
        : activeDevice?.label || "";

  const micDescription = error ? (
    <span className="text-red">{error}</span>
  ) : isDisconnectedSpecific ? (
    <span className="text-amber">
      {t("microphoneSettings.disconnectedDevice", {
        device: selectedMicDeviceLabel || t("microphoneSettings.unknownDevice"),
      })}
    </span>
  ) : resolvedDeviceName ? (
    t("microphoneSettings.using", { device: resolvedDeviceName })
  ) : (
    t("microphoneSettings.helpText")
  );

  return (
    <>
      <SettingsPanelRow>
        <div className="space-y-2">
          <SettingsRow
            label={t("microphoneSettings.inputDevice")}
            labelId={inputLabelId}
            description={micDescription}
          >
            <div className="flex items-center gap-1.5">
              {error ? (
                onOpenPermissions && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={onOpenPermissions}
                    className="h-7 text-xs"
                  >
                    {t("settingsPage.general.dictation.openPermissions")}
                  </Button>
                )
              ) : (
                <select
                  aria-labelledby={inputLabelId}
                  className={`${SETTINGS_SELECT_CLASS} max-w-52`}
                  value={selectorValue}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (value === "__system__") {
                      onSelectionModeChange("system");
                      return;
                    }
                    if (value === "__built-in__") {
                      onSelectionModeChange("built-in");
                      return;
                    }
                    const device = selectableDevices.find(
                      (candidate) => candidate.deviceId === value
                    );
                    if (!device) return;
                    onDeviceSelect(value, device.label);
                    onSelectionModeChange("specific");
                  }}
                >
                  <option value="__system__">{t("microphoneSettings.systemDefault")}</option>
                  <option value="__built-in__">
                    {t("microphoneSettings.preferBuiltIn.label")}
                  </option>
                  {microphoneSelectionMode === "specific" &&
                    hasValidSpecificId &&
                    !selectableDevices.some((device) => device.deviceId === selectorValue) && (
                      <option value={selectorValue} disabled>
                        {selectedMicDeviceLabel || t("microphoneSettings.unknownDevice")}
                      </option>
                    )}
                  {selectableDevices.map((device) => (
                    <option key={device.deviceId} value={device.deviceId}>
                      {device.label}
                      {device.isBuiltIn && !hasBuiltInLabel(device.label)
                        ? ` ${builtInSuffix}`
                        : ""}
                    </option>
                  ))}
                </select>
              )}
              <Button
                type="button"
                aria-label={t("common.refresh")}
                variant="outline"
                size="icon"
                onClick={loadDevices}
                disabled={isLoading}
                className="h-7 w-7 shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? "animate-spin" : ""}`} />
              </Button>
            </div>
          </SettingsRow>

          {microphoneSelectionMode === "built-in" &&
            !error &&
            !builtInDevice &&
            selectableDevices.length > 0 && (
              <div className="p-2.5 bg-amber-solid/10 dark:bg-amber-solid/20 border border-amber-solid/30 rounded-md">
                <p className="text-xs text-amber">{t("microphoneSettings.noBuiltInDetected")}</p>
              </div>
            )}
        </div>
      </SettingsPanelRow>

      {children}

      <SettingsPanelRow>
        <div className="space-y-2">
          <SettingsRow
            label={t("microphoneSettings.warmHold.label")}
            htmlFor={warmHoldId}
            description={t("microphoneSettings.warmHold.description")}
          >
            <select
              id={warmHoldId}
              className={`${SETTINGS_SELECT_CLASS} w-36`}
              aria-label={t("microphoneSettings.warmHold.label")}
              value={micWarmHoldSeconds}
              onChange={(event) => onMicWarmHoldSecondsChange(Number(event.target.value))}
            >
              {MIC_WARM_HOLD_CHOICES.map((seconds) => (
                <option key={seconds} value={seconds}>
                  {t(`microphoneSettings.warmHold.options.${seconds}`)}
                </option>
              ))}
            </select>
          </SettingsRow>
          {micWarmHoldSeconds > 0 && (
            <p className="text-xs text-secondary">{t("microphoneSettings.warmHold.privacyNote")}</p>
          )}
        </div>
      </SettingsPanelRow>
    </>
  );
};

export default MicrophoneSettings;
