import type { PasteToolsResult } from "../types/electron";
import { needsLinuxPasteToolGuidance } from "./linuxPasteTools";

export interface YdotoolStatus {
  isLinux: boolean;
  isWayland: boolean;
  hasYdotool: boolean;
  hasYdotoold: boolean;
  hasWtype: boolean;
  hasWlCopy: boolean;
  daemonRunning: boolean;
  hasService: boolean;
  hasUinput: boolean;
  hasUdevRule: boolean;
  hasGroup: boolean;
  isKde: boolean;
  isWlroots: boolean;
  isCosmic: boolean;
  requiresWlCopy: boolean;
  isNixOS: boolean;
}

export function isWaylandPasteReady(status: YdotoolStatus): boolean {
  const wlCopyRequired = status.requiresWlCopy || status.isKde;
  if (wlCopyRequired && !status.hasWlCopy) return false;
  if (status.isNixOS) {
    return status.isWlroots
      ? status.hasWtype
      : status.hasYdotool && status.hasUinput && status.daemonRunning;
  }
  const wtypeRequired = status.isWlroots || status.isCosmic;
  const ydotoolRequired = !status.isWlroots;
  if (wtypeRequired && !status.hasWtype) return false;
  if (
    ydotoolRequired &&
    (!status.hasYdotool ||
      !status.hasYdotoold ||
      !status.hasUinput ||
      !status.hasGroup ||
      !status.hasService ||
      !status.daemonRunning)
  ) {
    return false;
  }
  return true;
}

export function getPasteReadinessWarning({
  platform,
  accessibilityPermissionGranted,
  pasteToolsInfo,
  ydotoolStatus,
  t,
}: {
  platform: string;
  accessibilityPermissionGranted?: boolean;
  pasteToolsInfo?: PasteToolsResult | null;
  ydotoolStatus?: YdotoolStatus | null;
  t: (key: string) => string;
}): string | null {
  if (platform === "darwin") {
    return accessibilityPermissionGranted === false
      ? t("settingsPage.general.dictation.pasteNeedsAccessibility")
      : null;
  }
  if (platform === "linux") {
    if (ydotoolStatus?.isLinux && ydotoolStatus.isWayland) {
      if (isWaylandPasteReady(ydotoolStatus)) return null;
      if (ydotoolStatus.isNixOS) {
        return t("settingsPage.general.dictation.pasteNeedsNixOs");
      }
      if ((ydotoolStatus.isWlroots || ydotoolStatus.isCosmic) && !ydotoolStatus.hasWtype) {
        return t("settingsPage.general.dictation.pasteNeedsWtype");
      }
      if ((ydotoolStatus.requiresWlCopy || ydotoolStatus.isKde) && !ydotoolStatus.hasWlCopy) {
        return t("settingsPage.general.dictation.pasteNeedsWlCopy");
      }
      return t("settingsPage.general.dictation.pasteNeedsWayland");
    }
    if (
      pasteToolsInfo &&
      !pasteToolsInfo.isWayland &&
      needsLinuxPasteToolGuidance(pasteToolsInfo)
    ) {
      return t("settingsPage.general.dictation.pasteNeedsX11");
    }
  }
  return null;
}
