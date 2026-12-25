import { isBuiltInMicrophone } from "../utils/audioDeviceUtils";
import { getPlatform } from "../utils/platform";
import {
  CHROMIUM_ALIAS_DEVICE_IDS,
  normalizeMicrophoneLabel,
  resolveMicDeviceSelection,
} from "./micDeviceSelection";

export { CHROMIUM_ALIAS_DEVICE_IDS };

export const MICROPHONE_SELECTION_MODES = ["system", "built-in", "specific"];

// Every browser audio processing step off for recordings that are transcribed.
// AGC off: Chromium's AGC on Windows mutates the system mic volume via WASAPI (#476).
// Echo cancellation and noise suppression off to avoid latency and speech distortion.
// Stereo recording required — mono WebM breaks silence detection on Linux/PipeWire (#472).
export const TRANSCRIPTION_AUDIO_CONSTRAINTS = Object.freeze({
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: 2,
});

// Chromium lists the Windows default input twice ("default" and the
// "communications" role alias) under the device's own label. They are aliases,
// not candidates: matching them makes every Windows mic tie with itself.

export function getMicrophoneSelectionMode(settings = {}) {
  const hasSpecificDevice =
    Boolean(settings.selectedMicDeviceId) &&
    !CHROMIUM_ALIAS_DEVICE_IDS.has(settings.selectedMicDeviceId);
  if (MICROPHONE_SELECTION_MODES.includes(settings.microphoneSelectionMode)) {
    if (settings.microphoneSelectionMode === "specific" && !hasSpecificDevice) {
      return "system";
    }
    return settings.microphoneSelectionMode;
  }
  if (settings.preferBuiltInMic) return "built-in";
  return hasSpecificDevice ? "specific" : "system";
}

function comparableLabel(label) {
  return normalizeMicrophoneLabel(label).replace(/[^\p{L}\p{N}]+/gu, "");
}

export function resolveSystemDefaultMicDevice(devices, systemDefault) {
  const inputs = devices.filter((device) => device.kind === "audioinput");
  const chromiumDefault = inputs.find((device) => device.deviceId === "default") || null;
  const physicalInputs = inputs.filter((device) => !CHROMIUM_ALIAS_DEVICE_IDS.has(device.deviceId));
  const nativeName = systemDefault?.name?.trim();

  if (nativeName) {
    const target = comparableLabel(nativeName);
    const exactMatches = physicalInputs.filter(
      (device) => target && comparableLabel(device.label) === target
    );
    if (exactMatches.length === 1) {
      return { device: exactMatches[0], status: "native-exact", systemDefault };
    }

    const containedMatches = physicalInputs.filter((device) => {
      const candidate = comparableLabel(device.label);
      return (
        target.length >= 8 &&
        candidate.length >= 8 &&
        (candidate.includes(target) || target.includes(candidate))
      );
    });
    if (containedMatches.length === 1) {
      return { device: containedMatches[0], status: "native-compatible", systemDefault };
    }
  }

  if (chromiumDefault) {
    return {
      device: chromiumDefault,
      status: nativeName ? "chromium-default-unmatched" : "chromium-default",
      systemDefault,
    };
  }

  return {
    device: null,
    status: nativeName ? "native-unmatched" : "unavailable",
    systemDefault,
  };
}

export function resolveMicrophoneSelection(devices, settings, systemDefault = null) {
  const mode = getMicrophoneSelectionMode(settings);
  const inputs = devices.filter((device) => device.kind === "audioinput");

  if (mode === "system") {
    return { mode, ...resolveSystemDefaultMicDevice(inputs, systemDefault) };
  }

  if (mode === "built-in") {
    const device = inputs.find(
      (candidate) =>
        !CHROMIUM_ALIAS_DEVICE_IDS.has(candidate.deviceId) && isBuiltInMicrophone(candidate.label)
    );
    return { mode, device: device || null, status: device ? "built-in" : "unavailable" };
  }

  const selection = resolveMicDeviceSelection(
    inputs,
    settings.selectedMicDeviceId,
    settings.selectedMicDeviceLabel
  );
  return { mode, ...selection };
}

export function isCacheableMicrophoneResolution(resolution) {
  const deviceId = resolution?.device?.deviceId;
  return Boolean(deviceId && deviceId !== "default");
}

export async function resolvePreferredMicrophone({
  settings,
  mediaDevices = navigator.mediaDevices,
  forceSystemDefault = false,
  refreshSystemDefault = false,
  waitForSystemDefault = true,
  platform = getPlatform(),
  getSystemDefault = (options) => window.electronAPI?.getSystemDefaultMicrophone?.(options),
}) {
  const effectiveSettings = forceSystemDefault
    ? { ...settings, microphoneSelectionMode: "system", preferBuiltInMic: false }
    : settings;
  const mode = getMicrophoneSelectionMode(effectiveSettings);
  const devices = await mediaDevices.enumerateDevices();
  let systemDefault = null;

  // On macOS, Chromium's "default" device follows System Settings at every open,
  // so a looked-up name could only pin an input the user has since switched from.
  if (mode === "system" && platform !== "darwin") {
    try {
      systemDefault =
        (await getSystemDefault?.({ refresh: refreshSystemDefault, wait: waitForSystemDefault })) ||
        null;
    } catch {
      // The explicit Chromium "default" device below remains the safe fallback.
    }
  }

  const result = resolveMicrophoneSelection(devices, effectiveSettings, systemDefault);
  if (
    result.mode === "specific" &&
    result.device &&
    (result.status === "remapped" || !settings.selectedMicDeviceLabel)
  ) {
    settings.setSelectedMicDevice?.(result.device.deviceId, result.device.label);
  }
  return result;
}
