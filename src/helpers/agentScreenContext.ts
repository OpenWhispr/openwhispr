import type { ChatImageAttachment } from "../components/chat/types";
import { providerSupportsImages } from "../services/ai/inferenceProviders";
import { isLlmSelectionAllowed, isScreenContextAllowed } from "../stores/policyRules";
import { usePolicyStore } from "../stores/policyStore";
import { getSettings, useSettingsStore } from "../stores/settingsStore";
import { resolveChatStreamingInference } from "./dictationAgentInference";

// Resolve the image lane even for a text-only turn that might request a crop later.
export function agentScreenRoute() {
  const settings = getSettings();
  const policy = usePolicyStore.getState();
  const { config, attachScreenContext } = resolveChatStreamingInference(settings, {
    inferenceScope: "dictationAgent",
    hasScreenContext: true,
    isProviderImageWired: providerSupportsImages,
  });
  const { scope, mode, provider, model, cloudBaseUrl, remoteUrl } = config;
  const allowed = isScreenContextAllowed(policy) && isLlmSelectionAllowed(policy, config);
  return {
    key: JSON.stringify([
      scope,
      mode,
      provider,
      model,
      cloudBaseUrl,
      remoteUrl,
      attachScreenContext,
      settings.isSignedIn,
    ]),
    allowed,
    automatic: allowed && settings.voiceAgentScreenContext,
    preuploadCloud: attachScreenContext && mode === "openwhispr",
  };
}

export function currentAgentAttachment(
  attachment?: ChatImageAttachment | null,
  expected?: ReturnType<typeof agentScreenRoute>
) {
  if (!attachment) return null;
  const route = agentScreenRoute();
  if (!route.allowed || (expected && route.key !== expected.key)) return null;
  if (attachment.manual) return attachment;
  if (!route.automatic || expected?.automatic === false) return null;
  return !attachment.screenRoute || route.key === attachment.screenRoute ? attachment : null;
}

export function subscribeScreenRouteChange(invalidate: () => void, { manual = false } = {}) {
  let previous = agentScreenRoute();
  const check = () => {
    const next = agentScreenRoute();
    const revoked =
      previous.key !== next.key ||
      (!manual && previous.automatic && !next.automatic) ||
      (previous.allowed && !next.allowed);
    previous = next;
    if (revoked) invalidate();
  };
  const offSettings = useSettingsStore.subscribe(check);
  const offPolicy = usePolicyStore.subscribe(check);
  return () => {
    offSettings();
    offPolicy();
  };
}
