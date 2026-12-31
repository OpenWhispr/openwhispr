import { getCachedPlatform } from "./platform";

// macOS 27.3 moved input posting out of Accessibility: apps without an
// accessibility designation are granted under System & App Protection Override
// instead. Mirrors src/helpers/macAppControl.js for the renderer.
export function isAppControlPickerVersion(version: string | undefined): boolean {
  const [major = 0, minor = 0] = String(version ?? "")
    .split(".")
    .map(Number);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > 27 || (major === 27 && minor >= 3);
}

export function usesAppControlPicker(): boolean {
  if (getCachedPlatform() !== "darwin") return false;
  if (typeof window === "undefined") return false;
  return isAppControlPickerVersion(window.electronAPI?.getSystemInfo?.()?.osVersion);
}
