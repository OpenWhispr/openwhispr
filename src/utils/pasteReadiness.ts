import type { PasteToolsResult, YdotoolStatus } from "../types/electron";
import { needsLinuxPasteToolGuidance } from "./linuxPasteTools";
import { usesAppControlPicker } from "./macAppControl";

export type { YdotoolStatus };

export interface WaylandPasteRequirements {
  wtypeRequired: boolean;
  ydotoolRequired: boolean;
  wlCopyRequired: boolean;
}

/**
 * Single source of truth for Wayland paste tool requirements, matching
 * clipboard.js (wtype is wlroots-only; COSMIC uses uinput/ydotool due to
 * pop-os/cosmic-comp#2945) and linuxSession.js (KDE bridges XWayland clipboard
 * natively and does not require wl-copy).
 */
export function getWaylandPasteRequirements(status: YdotoolStatus): WaylandPasteRequirements {
  return {
    wtypeRequired: status.isWlroots,
    ydotoolRequired: !status.isWlroots,
    wlCopyRequired: status.requiresWlCopy,
  };
}

export function isWaylandPasteReady(
  status: YdotoolStatus,
  pasteToolsInfo?: PasteToolsResult | null
): boolean {
  const { wtypeRequired, wlCopyRequired } = getWaylandPasteRequirements(status);
  if (wlCopyRequired && !status.hasWlCopy) return false;
  if (wtypeRequired) {
    return status.hasWtype || pasteToolsInfo?.method === "hyprland-sendshortcut";
  }
  // GNOME/KDE RemoteDesktop portal or native uinput binary already paste without ydotoold.
  if (pasteToolsInfo?.method === "portal") return true;
  if (pasteToolsInfo?.hasNativeBinary && pasteToolsInfo?.hasUinput) return true;
  // Matches ensureYdotool.js: a running daemon with /dev/uinput access works even with
  // uaccess ACLs (no input group) or non-systemd autostart (no user unit file).
  return (
    status.hasYdotool &&
    status.hasUinput &&
    status.daemonRunning &&
    (status.isNixOS || status.hasYdotoold)
  );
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
    if (accessibilityPermissionGranted !== false) return null;
    return usesAppControlPicker()
      ? t("settingsPage.general.dictation.pasteNeedsAppControl")
      : t("settingsPage.general.dictation.pasteNeedsAccessibility");
  }
  if (platform === "linux") {
    if (ydotoolStatus?.isLinux && ydotoolStatus.isWayland) {
      if (isWaylandPasteReady(ydotoolStatus, pasteToolsInfo)) return null;
      const { wtypeRequired, wlCopyRequired } = getWaylandPasteRequirements(ydotoolStatus);
      if (wlCopyRequired && !ydotoolStatus.hasWlCopy) {
        return t("settingsPage.general.dictation.pasteNeedsWlCopy");
      }
      if (wtypeRequired && !ydotoolStatus.hasWtype) {
        return t("settingsPage.general.dictation.pasteNeedsWtype");
      }
      if (ydotoolStatus.isNixOS) {
        return t("settingsPage.general.dictation.pasteNeedsNixOs");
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
