import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { subscribeAuthBoundary } from "../lib/authRequestContext";
import { getLocalModel } from "../models/ModelRegistry";
import { localServerFetch } from "../services/ai/localServerFetch";
import { useEnterpriseIdentityStore } from "../stores/enterpriseIdentityStore";
import { isDesktopControlAllowed, isLlmSelectionAllowed } from "../stores/policyRules";
import { usePolicyStore } from "../stores/policyStore";
import { selectResolvedLLMConfig, useSettingsStore } from "../stores/settingsStore";
import { Loader2 } from "./icons";
import { Button } from "./ui/button";

type Result = "busy" | "failed" | "timeout" | { seconds: string; backend: string };

// Use the same local server as chat, without the user's instructions, history,
// tools or any provider routing. Never swap out another loaded model for a test.
async function timeSample(model: string, signal: AbortSignal): Promise<Result> {
  const name = getLocalModel(model)?.fileName.replace(/\.gguf$/, "");
  if (!name) return "failed";
  const before = await window.electronAPI.llamaServerStatus();
  signal.throwIfAborted();
  if (before.running && before.modelName !== name) return "busy";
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
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  signal.throwIfAborted();
  const status = await window.electronAPI.llamaServerStatus();
  if (!status.running || status.modelName !== name) return "failed";
  return {
    seconds,
    backend: status.backend === "vulkan" ? "Vulkan" : status.backend === "cpu" ? "CPU" : "",
  };
}

export function ControlCalibration({
  model,
  scope,
}: {
  model: string;
  scope: "dictationAgent" | "chatIntelligence";
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<"idle" | "running" | Result>("idle");
  const running = state === "running";
  useEffect(() => {
    if (!running) return;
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
    const timeout = setTimeout(() => {
      controller.abort();
      setState("timeout");
    }, 30_000);
    check();
    if (!controller.signal.aborted) {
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
  }, [running, model, scope]);

  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-secondary">
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-control-calibration={typeof state === "string" ? state : "done"}
        onClick={() => setState(running ? "idle" : "running")}
      >
        {running && <Loader2 className="motion-safe:animate-spin" aria-hidden="true" />}
        {running ? t("common.cancel") : t("models.controlCalibration.start")}
      </Button>
      <p role="status" aria-busy={running} className="flex-1 basis-48">
        <span className="block font-medium text-primary" dir="ltr">
          {getLocalModel(model)?.name}
          {typeof state === "object" && state.backend && ` · ${state.backend}`}
        </span>
        {typeof state === "object"
          ? t("models.controlCalibration.result", { seconds: state.seconds })
          : state === "idle" || state === "running"
            ? t("models.controlCalibration.hint")
            : t(`models.controlCalibration.${state}`)}
      </p>
    </div>
  );
}
