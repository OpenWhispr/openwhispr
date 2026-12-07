import { useEffect } from "react";
import type { TFunction } from "i18next";
import type { ToastContextType } from "../components/ui/useToast";
import type { AnnotateFailureReason } from "../types/electron";

// Main's failure reasons, never its raw English errors.
const ANNOTATE_ERROR_KEYS: Readonly<Record<string, string>> = {
  wayland: "annotate.errors.wayland",
  permission: "annotate.errors.permission",
  relaunch: "annotate.errors.relaunch",
  policy: "annotate.errors.policy",
  "capture-failed": "annotate.errors.captureFailed",
  accessibility: "annotate.errors.accessibility",
  "paste-failed": "annotate.errors.pasteFailed",
  "save-failed": "annotate.errors.saveFailed",
} satisfies Record<AnnotateFailureReason, string>;

/**
 * Surfaces main-process notifications (hotkey fallback/failure, a blocked
 * Windows key listener, GPU fallback, learned dictionary corrections) as toasts
 * in the dictation window.
 */
export function useMainProcessNotifications({
  toast,
  dismiss,
  t,
}: {
  toast: ToastContextType["toast"];
  dismiss: ToastContextType["dismiss"];
  t: TFunction;
}): void {
  useEffect(() => {
    const unsubscribeFallback = window.electronAPI?.onHotkeyFallbackUsed?.((data) => {
      toast({
        title: t("app.toasts.hotkeyChanged.title"),
        description: t("app.toasts.hotkeyChanged.description", {
          original: data.original,
          fallback: data.fallback,
        }),
        duration: 8000,
      });
    });

    // Main's translated reason names the hotkey, which matters when several slots
    // restore at startup.
    const showHotkeyFailure = (data: { error: string }) => {
      toast({
        title: t("app.toasts.hotkeyUnavailable.title"),
        description: data?.error || t("app.toasts.hotkeyUnavailable.description"),
        duration: 10000,
      });
    };
    const unsubscribeFailed = window.electronAPI?.onHotkeyRegistrationFailed?.(showHotkeyFailure);
    // evdev can reject several restored shortcuts before this window mounts.
    const takeLinuxRefusals = async () => {
      const refusals = await window.electronAPI?.takeLinuxHotkeyRefusals?.();
      refusals?.forEach(showHotkeyFailure);
    };
    const unsubscribeLinuxRefusals = window.electronAPI?.onLinuxHotkeyUnrecognized?.(() => {
      void takeLinuxRefusals();
    });
    void takeLinuxRefusals();

    // Recorded when the helper was blocked and dictation switched to a Tap
    // shortcut, often before this window listens, so it is taken from main on
    // mount and on the push. Taking it clears it, so it shows once even if this
    // effect was cleaned up meanwhile (StrictMode remounts). Without a shortcut,
    // the hotkey failure toast above already explains it.
    const takeListenerBlockedNotice = async () => {
      const notice = await window.electronAPI?.getPendingWindowsListenerBlocked?.();
      if (!notice?.hotkey) return;
      toast({
        title: t("app.toasts.keyListenerBlocked.title"),
        description: notice.message,
        duration: 12000,
      });
    };
    void takeListenerBlockedNotice();
    const unsubscribeListenerBlocked = window.electronAPI?.onWindowsPushToTalkUnavailable?.(
      (data) => {
        if (data.reason === "startup_failed") void takeListenerBlockedNotice();
      }
    );

    const showGpuFallbackToast = () => {
      let toastId: string;
      toastId = toast({
        title: t("app.toasts.gpuFallback.title"),
        description: t("app.toasts.gpuFallback.description"),
        duration: 10000,
        actions: [
          {
            label: t("app.toasts.gpuFallback.retry"),
            icon: "retry",
            dismissOnClick: false,
            onClick: async () => {
              try {
                const result = await window.electronAPI?.whisperGpuRetry?.();
                if (result?.success) dismiss(toastId);
              } catch {
                // silently fail — toast stays up for another attempt
              }
            },
          },
        ],
      });
    };
    const unsubscribeCudaFallback =
      window.electronAPI?.onCudaFallbackNotification?.(showGpuFallbackToast);
    const unsubscribeGpuFallback =
      window.electronAPI?.onGpuFallbackNotification?.(showGpuFallbackToast);

    // Annotate (experimental): main's report on a finished or refused annotation.
    const openAnnotateFolder = {
      label: t("annotate.result.openFolder"),
      onClick: () => {
        void window.electronAPI?.annotateOpenFolder?.()?.catch(() => {});
      },
    };
    const unsubscribeAnnotate = window.electronAPI?.onAnnotateResult?.((result) => {
      if (!result) return;
      const path = result.path ?? "";
      if (result.outcome === "pasted" || result.outcome === "copied") {
        toast({
          title: t(
            result.outcome === "pasted" ? "annotate.result.pasted" : "annotate.result.copied"
          ),
          variant: "success",
          duration: 4000,
        });
        return;
      }
      if (result.outcome === "saved") {
        toast({
          title: result.fellBackToFile
            ? t("annotate.result.savedFallback", { path })
            : t("annotate.result.saved", { path }),
          variant: "success",
          duration: 8000,
          actions: [openAnnotateFolder],
        });
        return;
      }
      toast({
        title: t("annotate.errors.title"),
        description: t(ANNOTATE_ERROR_KEYS[result.reason ?? ""] ?? "annotate.errors.captureFailed"),
        variant: "destructive",
        duration: 10000,
        // A file saved before a later step failed is still there.
        ...(path ? { actions: [openAnnotateFolder] } : {}),
      });
    });

    const unsubscribeCorrections = window.electronAPI?.onCorrectionsLearned?.((words) => {
      if (words && words.length > 0) {
        const wordList = words.map((w) => `“${w}”`).join(", ");
        let toastId: string;
        toastId = toast({
          title: t("app.toasts.addedToDict", { words: wordList }),
          variant: "success",
          duration: 6000,
          actions: [
            {
              label: t("app.toasts.undo"),
              dismissOnClick: false,
              onClick: async () => {
                try {
                  const result = await window.electronAPI?.undoLearnedCorrections?.(words);
                  if (result?.success) dismiss(toastId);
                } catch {
                  // silently fail — word stays in dictionary
                }
              },
            },
          ],
        });
      }
    });

    return () => {
      unsubscribeFallback?.();
      unsubscribeFailed?.();
      unsubscribeLinuxRefusals?.();
      unsubscribeListenerBlocked?.();
      unsubscribeCudaFallback?.();
      unsubscribeGpuFallback?.();
      unsubscribeCorrections?.();
      unsubscribeAnnotate?.();
    };
  }, [toast, dismiss, t]);
}
