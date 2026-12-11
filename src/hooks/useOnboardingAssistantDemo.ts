import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useChatStreaming } from "../components/chat/useChatStreaming";
import { resolveAssistantDemoEmailKey } from "../components/onboarding/assistantDemoScenario";
import { resolveChatStreamingInference } from "../helpers/dictationAgentInference.js";
import { providerSupportsImages } from "../services/ai/inferenceProviders";
import { isScreenContextAllowed } from "../stores/policyRules";
import { usePolicyStore } from "../stores/policyStore";
import { getSettings } from "../stores/settingsStore";
import { buildAssistantDemoRequest } from "../utils/onboardingDemo";
import { getPlatform } from "../utils/platform";
import type { ChatImageAttachment, Message } from "../components/chat/types";
import type { OnboardingDemoEvent } from "../types/electron";

export interface OnboardingAssistantCommand {
  text: string;
  attachment: ChatImageAttachment | null;
}

type DemoEventInput = Omit<OnboardingDemoEvent, "demoId" | "kind">;

/**
 * Answers the onboarding assistant demo headlessly from the dictation window,
 * where the screenshot, tool registry and Voice Assistant scope live. The reply
 * travels back as demo events: "replying" while it streams, "success" once it
 * lands, and "error" when the stream ends without a reply.
 */
export function useOnboardingAssistantDemo(publish: (event: DemoEventInput) => void) {
  const { t } = useTranslation();
  const [messages, setMessages] = useState<Message[]>([]);
  const repliedRef = useRef(false);
  const usedScreenContextRef = useRef(false);
  const { agentState, activeToolName, sendToAI } = useChatStreaming({
    setMessages,
    inferenceScope: "dictationAgent",
    nameUnavailableCapabilities: false,
    productHelpEnabled: false,
  });

  const reply = messages.find((message) => message.role === "assistant");
  const settled = agentState === "idle" && reply !== undefined && !reply.isStreaming;

  useEffect(() => {
    if (!reply) return;
    if (!settled) {
      const tool =
        activeToolName ||
        (usedScreenContextRef.current && !reply.content ? "look_at_screen" : undefined);
      publish({ status: "replying", text: reply.content, tool });
    } else if (!repliedRef.current) {
      publish({ status: "error", message: reply.content });
    }
  }, [activeToolName, publish, reply, settled]);

  return useCallback(
    (command: OnboardingAssistantCommand) => {
      repliedRef.current = false;
      const settings = getSettings();
      const calendarConnected =
        settings.gcalConnected ||
        settings.mcalConnected ||
        (getPlatform() === "darwin" && settings.appleCalendarConnected);
      const hasScreenContext =
        Boolean(command.attachment) &&
        isScreenContextAllowed(usePolicyStore.getState()) &&
        resolveChatStreamingInference(settings, {
          inferenceScope: "dictationAgent",
          hasScreenContext: true,
          isProviderImageWired: providerSupportsImages,
        }).attachScreenContext;
      usedScreenContextRef.current = hasScreenContext;
      const emailKey = resolveAssistantDemoEmailKey(calendarConnected);
      const request = buildAssistantDemoRequest(
        command.text,
        {
          senderName: t(`onboarding.rehaul.assistantDemo.${emailKey}.senderName`),
          subject: t(`onboarding.rehaul.assistantDemo.${emailKey}.subject`),
          body: t(`onboarding.rehaul.assistantDemo.${emailKey}.body`),
        },
        { calendarConnected, hasScreenContext }
      );
      const userMessage: Message = {
        id: crypto.randomUUID(),
        role: "user",
        content: request,
        isStreaming: false,
      };
      setMessages([userMessage]);
      void sendToAI(request, [userMessage], {
        attachment: command.attachment ?? undefined,
        onComplete: ({ content }) => {
          repliedRef.current = true;
          publish({ status: "success", text: content });
        },
      });
    },
    [publish, sendToAI, t]
  );
}
