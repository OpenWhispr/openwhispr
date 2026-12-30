import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopControlReleaseEnabled } from "../config/desktopControlRelease";
import { subscribeAuthBoundary } from "../lib/authRequestContext";
import { getLocalModel } from "../models/ModelRegistry";
import { localServerFetch } from "../services/ai/localServerFetch";
import { useEnterpriseIdentityStore } from "../stores/enterpriseIdentityStore";
import { isDesktopControlAllowed, isLlmSelectionAllowed } from "../stores/policyRules";
import { usePolicyStore } from "../stores/policyStore";
import { selectResolvedLLMConfig, useSettingsStore } from "../stores/settingsStore";
import type { LlamaServerStatus } from "../types/electron";
import { Loader2 } from "./icons";
import { Button } from "./ui/button";
import { DropdownMenuItem } from "./ui/dropdown-menu";

export type ControlSample = { model: string; rating: "fast" | "moderate" | "slow" };
type Result =
  | "busy"
  | "failed"
  | "timeout"
  | { seconds: string; backend: string; rating: ControlSample["rating"] };

function sampleBackend(status: LlamaServerStatus) {
  if (status.backend === "cpu") return "CPU";
  if (status.backend === "vulkan" && status.gpuAccelerated && !status.gpuFailed)
    return "GPU (Vulkan)";
  return "";
}

// Use the same local server as chat, without the user's instructions, history,
// tools or any provider routing. Never swap out another loaded model for a test.
async function timeSample(model: string, signal: AbortSignal): Promise<Result> {
  const name = getLocalModel(model)?.fileName.replace(/\.gguf$/, "");
  if (!name) return "failed";
  const before = await window.electronAPI.llamaServerStatus();
  signal.throwIfAborted();
  if (before.available === false) return "failed";
  if ((before.running || before.modelName) && before.modelName !== name) return "busy";
  const started = performance.now();
  const request = localServerFetch(model, true);
  const response = await request("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "omit",
    redirect: "error",
    signal,
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "user",
          content: "Sample buttons: 1 Cancel, 2 Next, 3 Back. Reply only with the number of Next.",
        },
      ],
      temperature: 0,
      max_tokens: 48,
    }),
  });
  if (!response.ok || !(await response.json()).choices?.[0]?.message?.content?.trim())
    return "failed";
  // Rate the displayed sample, not a prediction of full task duration.
  const seconds = Math.round((performance.now() - started) / 100) / 10;
  signal.throwIfAborted();
  const status = await window.electronAPI.llamaServerStatus();
  if (!status.running || status.modelName !== name) return "failed";
  // Don't label a sample with a different runtime that took over mid-request.
  if (before.running && sampleBackend(before) !== sampleBackend(status)) return "failed";
  return {
    seconds: seconds.toFixed(1),
    rating: seconds < 3 ? "fast" : seconds < 10 ? "moderate" : "slow",
    backend: sampleBackend(status),
  };
}

interface ControlCalibrationProps {
  model: string;
  scope: "dictationAgent" | "chatIntelligence";
  menu?: boolean;
  onRatingChange?: (sample: ControlSample | null) => void;
}

export function ControlCalibration(props: ControlCalibrationProps) {
  if (!isDesktopControlReleaseEnabled()) return null;
  return <ControlCalibrationInner {...props} />;
}

function ControlCalibrationInner({
  model,
  scope,
  menu = false,
  onRatingChange,
}: ControlCalibrationProps) {
  const { t } = useTranslation();
  const statusId = useId();
  const [state, setState] = useState<"idle" | "running" | Result>("idle");
  const running = state === "running";
  useEffect(() => {
    if (state === "idle") return;
    const controller = new AbortController();
    const cancel = () => {
      controller.abort();
      setState("idle");
    };
    const check = () => {
      const config = selectResolvedLLMConfig(useSettingsStore.getState(), scope);
      const policy = usePolicyStore.getState();
      if (
        config.mode !== "local" ||
        config.model !== model ||
        !isDesktopControlAllowed(policy) ||
        !isLlmSelectionAllowed(policy, config)
      )
        cancel();
    };
    const subscriptions = [
      useSettingsStore.subscribe(check),
      useEnterpriseIdentityStore.subscribe(check),
      usePolicyStore.subscribe(check),
      subscribeAuthBoundary(cancel),
    ];
    check();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    if (state === "running" && !controller.signal.aborted) {
      timeout = setTimeout(() => {
        controller.abort();
        setState("timeout");
      }, 30_000);
      void timeSample(model, controller.signal).then(
        (result) => {
          if (!controller.signal.aborted) setState(result);
        },
        () => {
          if (!controller.signal.aborted) setState("failed");
        }
      );
    }
    return () => {
      clearTimeout(timeout);
      controller.abort();
      subscriptions.forEach((unsubscribe) => unsubscribe());
    };
  }, [state, model, scope]);

  useEffect(() => {
    if (typeof state !== "object") return;
    onRatingChange?.({ model, rating: state.rating });
    // The acceleration settings can restart the server or fall back to CPU
    // without a selection change. Only poll while a result is visible.
    const name = getLocalModel(model)?.fileName.replace(/\.gguf$/, "");
    let active = true;
    const timer = setInterval(async () => {
      const status = await window.electronAPI.llamaServerStatus().catch(() => null);
      if (
        active &&
        (!status?.running || status.modelName !== name || sampleBackend(status) !== state.backend)
      ) {
        setState("idle");
      }
    }, 5000);
    return () => {
      active = false;
      clearInterval(timer);
      onRatingChange?.(null);
    };
  }, [model, state, onRatingChange]);

  const toggle = () => setState(running ? "idle" : "running");
  const label = (
    <>
      {running && <Loader2 className="motion-safe:animate-spin" aria-hidden="true" />}
      {running ? t("common.cancel") : t("models.controlCalibration.start")}
    </>
  );
  const calibration = typeof state === "string" ? state : "done";

  return (
    <div
      className={
        menu
          ? "text-xs text-secondary"
          : "mb-3 flex flex-wrap items-center gap-2 text-xs text-secondary"
      }
    >
      {menu ? (
        <DropdownMenuItem
          data-control-calibration={calibration}
          aria-describedby={statusId}
          className="gap-1.5 px-1 py-1 text-xs font-medium text-brand-solid"
          onSelect={(event) => {
            event.preventDefault();
            toggle();
          }}
        >
          {label}
        </DropdownMenuItem>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-control-calibration={calibration}
          aria-describedby={statusId}
          onClick={toggle}
        >
          {label}
        </Button>
      )}
      <p
        id={statusId}
        role="status"
        aria-busy={running}
        className={menu ? "leading-snug" : "flex-1 basis-48"}
      >
        {(!menu || state !== "idle") && (
          <>
            <span className="block font-medium text-primary">
              <bdi dir="ltr">
                {getLocalModel(model)?.name}
                {typeof state === "object" && state.backend && ` · ${state.backend}`}
              </bdi>
              {typeof state === "object" &&
                ` · ${t(`models.controlCalibration.rating.${state.rating}`)}`}
            </span>
            {typeof state === "object"
              ? t("models.controlCalibration.result", { seconds: state.seconds }) +
                " " +
                t(`models.controlCalibration.advice.${state.rating}`)
              : state === "idle" || state === "running"
                ? t("models.controlCalibration.hint")
                : t(`models.controlCalibration.${state}`)}
          </>
        )}
      </p>
    </div>
  );
}
