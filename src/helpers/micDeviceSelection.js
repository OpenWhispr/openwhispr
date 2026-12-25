export const CHROMIUM_ALIAS_DEVICE_IDS = new Set(["default", "communications"]);

export function normalizeMicrophoneLabel(label = "") {
  return String(label)
    .normalize("NFKC")
    .replace(/^\s*(?:default|communications)\s*-\s*/i, "")
    .replace(/\s*\((?:built[ -]?in|default|bluetooth)\)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase();
}

/**
 * Reconcile a saved microphone preference with the devices Chromium currently
 * exposes. deviceId is preferred while it remains valid; the label is only a
 * recovery key when exactly one current input matches (exact first, then
 * normalized to survive OS prefix/suffix changes like "Default - " or "(Bluetooth)").
 */
export function resolveMicDeviceSelection(devices, selectedDeviceId, selectedDeviceLabel) {
  if (!selectedDeviceId || CHROMIUM_ALIAS_DEVICE_IDS.has(selectedDeviceId)) {
    return { device: null, status: "default" };
  }

  // Callers pass raw MediaDeviceInfo lists or pre-filtered inputs without a kind.
  const audioInputs = devices.filter(
    (device) =>
      (device.kind === undefined || device.kind === "audioinput") &&
      Boolean(device.deviceId) &&
      !CHROMIUM_ALIAS_DEVICE_IDS.has(device.deviceId)
  );
  const exactMatch = audioInputs.find((device) => device.deviceId === selectedDeviceId);

  if (exactMatch) {
    return { device: exactMatch, status: "exact" };
  }

  if (!selectedDeviceLabel) {
    return { device: null, status: "missing" };
  }

  const labelMatches = audioInputs.filter((device) => device.label === selectedDeviceLabel);

  if (labelMatches.length === 1) {
    return { device: labelMatches[0], status: "remapped" };
  }

  if (labelMatches.length > 1) {
    return { device: null, status: "ambiguous" };
  }

  const normalizedTarget = normalizeMicrophoneLabel(selectedDeviceLabel);
  if (!normalizedTarget) {
    return { device: null, status: "missing" };
  }

  const normalizedMatches = audioInputs.filter(
    (device) => normalizeMicrophoneLabel(device.label) === normalizedTarget
  );

  if (normalizedMatches.length === 1) {
    return { device: normalizedMatches[0], status: "remapped" };
  }

  return {
    device: null,
    status: normalizedMatches.length > 1 ? "ambiguous" : "missing",
  };
}
