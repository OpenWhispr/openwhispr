import type { TFunction } from "i18next";
import { describeProviderError, type ProviderErrorDescription } from "./describeProviderError";
import { selectionEditFailureKey } from "./selectionEditFailure";

type TransformError = Error & {
  code?: string;
  messageKey?: string;
  technicalDetails?: ProviderErrorDescription["technicalDetails"];
};

/** The pill for a transform that stopped before it had a rewrite. */
export function describeTransformError(
  error: TransformError,
  name: string,
  t: TFunction
): ProviderErrorDescription & { title: string } {
  if (error.code === "TRANSFORM_NO_MODEL" || error.code === "MODEL_NOT_DOWNLOADED") {
    return {
      title: t("transforms.errors.didntRunTitle", { name }),
      description: t(error.messageKey ?? "transforms.errors.noModel"),
      settingsTarget: "dictationCleanup",
    };
  }
  const title = t("transforms.errors.failedTitle", { name });
  const replyFailure = selectionEditFailureKey(error);
  if (replyFailure) return { title, description: t(replyFailure) };
  if (error.messageKey) return { title, ...describeProviderError(error, t) };
  // An unclassified message is English, so it only travels with Copy details.
  return {
    title,
    description: t("transforms.errors.failedGeneric"),
    technicalDetails: error.technicalDetails ?? { underlyingError: error.message },
  };
}
