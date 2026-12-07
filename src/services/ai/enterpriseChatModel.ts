import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider";
import type { EnterpriseTextProvider } from "../../models/ModelRegistry";
import {
  getEnterpriseCallSettings,
  waitForEnterpriseSecretPublication,
  type EnterpriseCallSettings,
} from "./enterpriseSettings";
import type { InferenceScope } from "../../config/inferenceScopes";

// Enterprise SDKs (Bedrock/Azure/Vertex) must run in the main process — SigV4
// signing and CORS rule out renderer fetches. This LanguageModelV3 shim keeps
// streamText and tool execution in the renderer while proxying doStream over
// IPC: main runs the provider stream and relays each part verbatim.

// Structured-clone whitelist — abortSignal and other non-serializable call
// options must not cross the IPC boundary.
const SERIALIZABLE_OPTION_KEYS = [
  "prompt",
  "maxOutputTokens",
  "temperature",
  "stopSequences",
  "topP",
  "topK",
  "presencePenalty",
  "frequencyPenalty",
  "responseFormat",
  "seed",
  "tools",
  "toolChoice",
  "providerOptions",
] as const;

function pickSerializableOptions(options: LanguageModelV3CallOptions) {
  const picked: Record<string, unknown> = {};
  for (const key of SERIALIZABLE_OPTION_KEYS) {
    const value = options[key];
    if (value !== undefined) picked[key] = value;
  }
  return picked;
}

export function createEnterpriseChatModel(
  provider: EnterpriseTextProvider,
  modelId: string,
  inferenceScope: InferenceScope = "chatIntelligence"
): LanguageModelV3 {
  // A tool follow-up belongs to the account and workspace that started this
  // conversation turn, but carries their current credentials and configuration
  // generation, so a token rotation or an unrelated admin edit doesn't fail it.
  const started = getEnterpriseCallSettings(provider, inferenceScope).managedContext;
  const settingsForStep = (): EnterpriseCallSettings => {
    const settings = getEnterpriseCallSettings(provider, inferenceScope);
    const current = settings.managedContext;
    const mismatch = started
      ? current?.accountId !== started.accountId ||
        current.workspaceId !== started.workspaceId ||
        current.provider !== started.provider
      : Boolean(current);
    if (mismatch)
      throw Object.assign(
        new Error("Managed enterprise configuration changed. Retry the request."),
        {
          code: "MANAGED_CONFIG_CHANGED",
          messageKey: "common.managedConfigLoading",
        }
      );
    return settings;
  };
  return {
    specificationVersion: "v3",
    provider: `enterprise.${provider}`,
    modelId,
    supportedUrls: {},

    async doGenerate() {
      throw new Error("Enterprise chat models are streaming-only; use doStream.");
    },

    async doStream(options: LanguageModelV3CallOptions) {
      const api = window.electronAPI;
      if (!api?.enterpriseStreamStart || !api.onEnterpriseStreamPart) {
        throw new Error("Enterprise streaming is not available in this environment");
      }

      options.abortSignal?.throwIfAborted();
      const config = settingsForStep();
      await waitForEnterpriseSecretPublication(provider, config);
      const streamId = crypto.randomUUID();
      let removeAbortListener: (() => void) | undefined;
      let unsubscribe: (() => void) | undefined;
      const stopListening = (): void => {
        removeAbortListener?.();
        removeAbortListener = undefined;
        unsubscribe?.();
        unsubscribe = undefined;
      };

      let settled = false;
      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        start: (controller) => {
          const fail = (
            message: string,
            meta?: {
              messageKey?: string;
              messageParams?: Record<string, string>;
              code?: string;
              retryable?: boolean;
            }
          ) => {
            if (settled) return;
            settled = true;
            stopListening();
            const err = new Error(message) as Error & {
              messageKey?: string;
              messageParams?: Record<string, string>;
              code?: string;
              retryable?: boolean;
            };
            if (meta?.messageKey) err.messageKey = meta.messageKey;
            if (meta?.messageParams) err.messageParams = meta.messageParams;
            if (meta?.code) err.code = meta.code;
            if (meta?.retryable !== undefined) err.retryable = meta.retryable;
            controller.error(err);
          };

          unsubscribe = api.onEnterpriseStreamPart!((payload) => {
            if (payload.streamId !== streamId) return;
            if (payload.error) {
              fail(payload.error, payload);
            } else if (payload.done) {
              if (settled) return;
              settled = true;
              stopListening();
              controller.close();
            } else if (payload.part) {
              if (settled) return;
              controller.enqueue(payload.part as LanguageModelV3StreamPart);
            }
          });

          const abort = (): void => {
            if (settled) return;
            settled = true;
            stopListening();
            void api.enterpriseStreamCancel?.(streamId);
            controller.error(options.abortSignal?.reason);
          };
          options.abortSignal?.addEventListener("abort", abort, { once: true });
          removeAbortListener = () => options.abortSignal?.removeEventListener("abort", abort);

          api.enterpriseStreamStart!({
            streamId,
            provider,
            modelId,
            config,
            options: pickSerializableOptions(options),
          })
            .then((result) => {
              if (result && !result.success)
                fail(result.error || "Enterprise stream failed", result);
            })
            .catch((error: Error) => fail(error.message));
        },
        cancel: () => {
          settled = true;
          stopListening();
          api.enterpriseStreamCancel?.(streamId);
        },
      });

      return { stream };
    },
  };
}
