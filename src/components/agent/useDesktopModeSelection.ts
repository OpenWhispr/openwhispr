import { useEffect, useRef } from "react";
import { subscribeAuthBoundary } from "../../lib/authRequestContext";
import { setDesktopControlMode, useDesktopModeStore } from "../../stores/desktopModeStore";
import { subscribeInferenceRouteChange } from "../../stores/enterpriseIdentityStore";
import type { DesktopControlMode } from "../../types/desktopAgent";
import { prewarmDesktopControl } from "../chat/prewarmDesktopControl";

// Only a user gesture can start preparation. Hydrating the persisted mode or
// becoming idle again must not load a model.
export function useDesktopModeSelection(busy: boolean, model?: string, disableThinking?: boolean) {
  const session = useRef<{ mode: DesktopControlMode; controller: AbortController } | null>(null);
  useEffect(() => {
    if (!model) return;
    const cancel = () => {
      session.current?.controller.abort();
      session.current = null;
    };
    const onVisibility = () => {
      if (document.hidden) cancel();
    };
    const api = window.electronAPI;
    const disposers = [
      subscribeAuthBoundary(cancel),
      subscribeInferenceRouteChange(cancel, ["dictationAgent", "chatIntelligence"]),
      useDesktopModeStore.subscribe(({ mode }) => {
        if (session.current?.mode !== mode) cancel();
      }),
      api?.desktopAgent?.onEmergencyStop?.(cancel),
      api?.desktopAgent?.onHumanTakeover?.(cancel),
      api?.onAgentWindowDismiss?.(cancel),
    ];
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancel();
      document.removeEventListener("visibilitychange", onVisibility);
      disposers.forEach((dispose) => dispose?.());
    };
  }, [model, disableThinking]);

  return (mode: DesktopControlMode, app?: string | null) => {
    const confirmed = setDesktopControlMode(mode, app);
    const desktop = window.electronAPI?.desktopAgent;
    if (
      // A real turn claims a matching startup in main. Don't cancel it on
      // submit before main can join it, or queue speculative work mid-turn.
      busy ||
      !model ||
      (mode !== "background" && mode !== "control") ||
      session.current?.mode === mode ||
      !desktop?.setMode ||
      !desktop.openTarget ||
      !(desktop.runPlan || desktop.executeStep) ||
      document.hidden
    )
      return;

    const controller = new AbortController();
    session.current = { mode, controller };
    void confirmed
      .then(async (accepted) => {
        if (controller.signal.aborted) return;
        if (!accepted || useDesktopModeStore.getState().mode !== mode) {
          session.current = null;
          return;
        }
        const warmed = await prewarmDesktopControl(model, mode, controller.signal, disableThinking);
        if (!warmed && session.current?.controller === controller) session.current = null;
      })
      .catch(() => {
        // An unavailable model must never interfere with mode selection.
        if (session.current?.controller === controller) session.current = null;
      });
  };
}
