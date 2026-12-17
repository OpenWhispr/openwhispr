import type { TFunction } from "i18next";
import { describeProviderError, type ProviderErrorDescription } from "./describeProviderError";
import { selectionEditFailureKey } from "./selectionEditFailure";

type TransformError = Error & {
  code?: string;
  messageKey?: string;
  technicalDetails?: ProviderErrorDescription["technicalDetails"];
};

const PREFLIGHT_ERROR_CODES = new Set([
  "TRANSFORM_NO_MODEL",
  "MODEL_NOT_DOWNLOADED",
  "POLICY_MODEL_BLOCKED",
  "POLICY_LOCAL_MODE_BLOCKED",
  "POLICY_RESTRICTED",
  "API_KEY_MISSING",
]);

/** The pill for a transform that stopped before it had a rewrite. */
export function describeTransformError(
  error: TransformError | null | undefined,
  name: string,
  t: TFunction
): ProviderErrorDescription & { title: string } {
  const code = error?.code;
  if (code === "TRANSFORM_NO_MODEL" || code === "MODEL_NOT_DOWNLOADED") {
    return {
      title: t("transforms.errors.didntRunTitle", { name }),
      description: t(
        code === "MODEL_NOT_DOWNLOADED"
          ? "transforms.errors.modelNotDownloaded"
          : (error?.messageKey ?? "transforms.errors.noModel")
      ),
      settingsTarget: "dictationCleanup",
    };
  }
  const title = t(
    code && PREFLIGHT_ERROR_CODES.has(code)
      ? "transforms.errors.didntRunTitle"
      : "transforms.errors.failedTitle",
    { name }
  );
  const replyFailure = error ? selectionEditFailureKey(error) : null;
  if (replyFailure) return { title, description: t(replyFailure) };
  if (error?.messageKey) {
    const described = describeProviderError(error, t);
    return {
      title,
      ...described,
      ...(described.settingsTarget === "llms"
        ? { settingsTarget: "dictationCleanup" as const }
        : {}),
    };
  }
  // An unclassified message is English, so it only travels with Copy details.
  return {
    title,
    description: t("transforms.errors.failedGeneric"),
    technicalDetails: error?.technicalDetails ?? {
      underlyingError: error?.message ?? String(error ?? ""),
    },
  };
}
