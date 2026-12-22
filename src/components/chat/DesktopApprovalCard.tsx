import { useEffect, useRef, useState, type MouseEvent, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Shield } from "../icons";
import { cn } from "../lib/utils";
import { Button } from "../ui/button";
import {
  cancelDesktopApproval,
  confirmDesktopApproval,
  dismissDesktopApproval,
  settleDesktopApproval,
  type DesktopApprovalEntry,
} from "../../stores/desktopApprovalStore";
import { revealHiddenCharacters } from "../../utils/revealHiddenCharacters";

const DESKTOP_APPROVAL_ARM_MS = 400;
const EXPIRY_COUNTDOWN_THRESHOLD_S = 30;

const ACTION_PREVIEW_CLASS =
  "mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-default/70 bg-surface-primary px-2.5 py-2 text-[12px] leading-relaxed text-primary/90";

function resolveFailureMessage(
  t: (key: string, options?: Record<string, unknown>) => string,
  reason?: string | null
): string | null {
  if (!reason) return null;
  switch (reason) {
    case "approval_dwell_too_short":
    case "synthetic_input_cooldown":
      return t("agentWindow.desktopApproval.reasons.waitThenRetry");
    case "untrusted_gesture_rejected":
      return t("agentWindow.desktopApproval.reasons.physicalClickRequired");
    case "approval_expired":
      return t("agentWindow.desktopApproval.reasons.expired");
    case "accessibility_permission_required":
      return t("agentWindow.desktopApproval.reasons.accessibilityRequired");
    case "password_hold_generation_changed":
    case "secure_input":
    case "password_field_blocked":
      return t("agentWindow.desktopApproval.reasons.secureFieldActive");
    case "element_identity_changed":
    case "element_not_found":
    case "element_disabled":
      return t("agentWindow.desktopApproval.reasons.targetChanged");
    case "human_takeover":
      return t("agentWindow.desktopApproval.reasons.manualInput");
    case "killswitch_active":
      return t("agentWindow.desktopApproval.reasons.emergencyStopped");
    default:
      return null;
  }
}

/**
 * Hardened confirmation card for high-risk desktop actions.
 * Reveal-escapes invisible Unicode characters, delays button arming by 400 ms to
 * prevent popup-under-cursor clickjacking, and enforces trusted physical gestures
 * verified independently in the main process.
 */
export function DesktopApprovalCard({
  entry,
  frameless = false,
}: {
  entry: DesktopApprovalEntry;
  frameless?: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const cardRef = useRef<HTMLDivElement>(null);
  const [armed, setArmed] = useState(() => Date.now() - entry.createdAt >= DESKTOP_APPROVAL_ARM_MS);
  const [remainingSeconds, setRemainingSeconds] = useState<number | null>(() => {
    const secs = Math.ceil((entry.expiresAt - Date.now()) / 1000);
    return secs <= EXPIRY_COUNTDOWN_THRESHOLD_S ? Math.max(0, secs) : null;
  });

  useEffect(() => {
    const remaining = DESKTOP_APPROVAL_ARM_MS - (Date.now() - entry.createdAt);
    if (remaining <= 0) {
      setArmed(true);
      return undefined;
    }
    setArmed(false);
    const timer = window.setTimeout(() => setArmed(true), remaining);
    return () => window.clearTimeout(timer);
  }, [entry.approvalId, entry.createdAt]);

  useEffect(() => {
    if (entry.state !== "pending") {
      setRemainingSeconds(null);
      return undefined;
    }

    const syncCountdown = () => {
      const msLeft = entry.expiresAt - Date.now();
      if (msLeft <= 0) {
        setRemainingSeconds(0);
        settleDesktopApproval(entry.approvalId, "failed", "approval_expired");
        return;
      }
      const secs = Math.ceil(msLeft / 1000);
      setRemainingSeconds(secs <= EXPIRY_COUNTDOWN_THRESHOLD_S ? secs : null);
    };

    syncCountdown();
    const interval = window.setInterval(syncCountdown, 1000);
    return () => window.clearInterval(interval);
  }, [entry.approvalId, entry.expiresAt, entry.state]);

  const handleConfirm = (event: MouseEvent<HTMLButtonElement>) => {
    if (!armed || entry.state !== "pending") return;
    const isTrusted = event.nativeEvent.isTrusted === true;
    if (!isTrusted) return;
    cardRef.current?.focus({ preventScroll: true });
    void confirmDesktopApproval(entry.approvalId, true);
  };

  const handleCancel = () => {
    cardRef.current?.focus({ preventScroll: true });
    void cancelDesktopApproval(entry.approvalId);
  };

  const handleDismiss = () => {
    dismissDesktopApproval(entry.approvalId);
  };

  const shownSummary = revealHiddenCharacters(entry.summary || "");
  const shownReason = revealHiddenCharacters(entry.verdict?.reason || "");
  const shownApp = entry.appName ? revealHiddenCharacters(entry.appName) : "";
  const localizedReason = resolveFailureMessage(t, entry.failureReason);
  const canOpenAccessibilitySettings =
    entry.state === "failed" &&
    entry.failureReason === "accessibility_permission_required" &&
    typeof window.electronAPI?.openAccessibilitySettings === "function";

  const highRiskCategory =
    entry.verdict?.category === "destructive" ||
    entry.verdict?.category === "financial" ||
    entry.verdict?.category === "credentials";

  return (
    <div
      ref={cardRef}
      tabIndex={-1}
      data-desktop-approval-card={entry.approvalId}
      data-state={entry.state}
      onKeyDown={(ev) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          void window.electronAPI?.desktopAgent?.reportEscape?.().catch(() => {});
          if (entry.state === "pending") {
            void cancelDesktopApproval(entry.approvalId);
          } else if (entry.state === "failed") {
            dismissDesktopApproval(entry.approvalId);
          }
        }
      }}
      className={cn(
        "my-0 w-full rounded-2xl bg-surface-secondary p-3.5 text-[13px] outline-none focus-visible:ring-1 focus-visible:ring-focus",
        frameless ? "border-0" : "border border-default/70"
      )}
    >
      <div className="flex items-start gap-2.5">
        <div
          data-desktop-risk-category={entry.verdict?.category || "none"}
          className={cn(
            "mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md",
            highRiskCategory
              ? "border border-amber bg-amber-surface text-amber"
              : "bg-brand-solid/5 text-brand-solid dark:bg-brand-solid/10"
          )}
        >
          <Shield size={14} />
        </div>
        <div className="min-w-0 flex-1">
          <p className="break-words font-medium text-primary" dir="auto">
            {shownApp
              ? t("agentWindow.desktopApproval.titleWithApp", { app: shownApp })
              : t("agentWindow.desktopApproval.title")}
          </p>
          {shownReason && (
            <p className="break-words text-xs text-secondary" dir="auto">
              {shownReason}
            </p>
          )}
        </div>
      </div>

      <pre dir="auto" className={cn(ACTION_PREVIEW_CLASS, "font-sans")}>
        {shownSummary}
      </pre>

      <div role="status" aria-live="polite" className="text-xs">
        {entry.state === "pending" && localizedReason && (
          <p className="mt-2 text-secondary">{localizedReason}</p>
        )}
        {entry.state === "confirming" && (
          <p className="mt-2 text-secondary">{t("agentWindow.desktopApproval.running")}</p>
        )}
        {entry.state === "approved" && (
          <p className="mt-2 text-primary">{t("agentWindow.desktopApproval.approved")}</p>
        )}
        {entry.state === "cancelled" && (
          <p className="mt-2 text-secondary">{t("agentWindow.desktopApproval.cancelled")}</p>
        )}
        {entry.state === "failed" && (
          <p className="mt-2 text-red">
            {localizedReason ?? t("agentWindow.desktopApproval.failed")}
          </p>
        )}
      </div>

      {(entry.state === "pending" || entry.state === "confirming") && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            data-desktop-approve-button=""
            aria-disabled={!armed || entry.state !== "pending" || undefined}
            className={cn((!armed || entry.state !== "pending") && "cursor-not-allowed opacity-50")}
            onClick={handleConfirm}
          >
            {t("agentWindow.desktopApproval.approve")}
          </Button>
          {entry.state === "pending" && (
            <Button size="sm" variant="ghost" data-desktop-cancel-button="" onClick={handleCancel}>
              {t("common.cancel")}
            </Button>
          )}
          {entry.state === "pending" && remainingSeconds !== null && remainingSeconds > 0 && (
            <span className="ms-auto text-[11px] tabular-nums text-secondary">
              {t("agentWindow.desktopApproval.expiresIn", { seconds: remainingSeconds })}
            </span>
          )}
        </div>
      )}

      {entry.state === "failed" && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          {canOpenAccessibilitySettings && (
            <Button
              size="sm"
              data-open-accessibility-settings="true"
              onClick={() => {
                void window.electronAPI?.openAccessibilitySettings?.();
              }}
            >
              {t("agentWindow.desktopApproval.openAccessibilitySettings")}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={handleDismiss}>
            {t("common.dismiss")}
          </Button>
        </div>
      )}
    </div>
  );
}
