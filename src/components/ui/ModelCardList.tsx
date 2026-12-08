import type { ReactNode } from "react";
import { Globe, Download, Trash2, X, ExternalLink } from "../icons";
import { useTranslation } from "react-i18next";
import { Button } from "./button";
import { cn } from "../lib/utils";
import type { ColorScheme } from "../../utils/modelPickerStyles";
import { createExternalLinkHandler, withUtm } from "../../utils/externalLinks";
import { isListedModel } from "../../models/legacyModels";

export interface ModelCardOption {
  value: string;
  label: string;
  description?: string;
  specUrl?: string;
  icon?: string;
  invertInDark?: boolean;
  // Explicit group for SearchableModelList; falls back to the "provider/"
  // prefix of `value` when absent (e.g. Bedrock ids carry no slash).
  group?: string;
  // Local model properties (optional)
  isDownloaded?: boolean;
  isDownloading?: boolean;
  isCancelling?: boolean;
  recommended?: boolean;
  // Shown grayed out and can't be picked; a downloaded one can still be deleted.
  legacy?: boolean;
  policyBlocked?: boolean;
  policyRefusal?: { labelKey: string; hintKey: string };
}

const COLOR_CONFIG: Record<
  ColorScheme,
  {
    selected: string;
    default: string;
  }
> = {
  purple: {
    selected:
      "border-brand-solid/30 bg-brand-solid/8 dark:bg-brand-solid/6 dark:border-brand-solid/20 shadow-[0_0_0_1px_oklch(0.62_0.22_260/0.12),0_0_10px_-3px_oklch(0.62_0.22_260/0.18)]",
    default: "border-default bg-surface-secondary hover:border-hover hover:bg-surface-tertiary/60",
  },
  blue: {
    selected:
      "border-brand-solid/30 bg-brand-solid/10 dark:bg-brand-solid/6 shadow-[0_0_0_1px_oklch(0.62_0.22_260/0.15),0_0_12px_-3px_oklch(0.62_0.22_260/0.2)]",
    default: "border-default bg-surface-secondary hover:border-hover hover:bg-surface-tertiary/60",
  },
};

// The default card without its hover lift: a legacy card can't be picked.
const LEGACY_CARD_CLASS = "border-default bg-surface-secondary";

interface ModelCardProps {
  model: ModelCardOption;
  isSelected: boolean;
  onSelect: (modelId: string) => void;
  colorScheme?: ColorScheme;
  // Long-form descriptions (e.g. OpenRouter) fill the row and ellipsize
  // instead of sitting flush-right like short metadata.
  truncateDescription?: boolean;
  accessory?: ReactNode;
  // A list driven from its search field keeps its cards out of the Tab order.
  tabStop?: boolean;
  // Local model actions (optional - when provided, enables local model UI)
  onDownload?: (modelId: string) => void;
  onDelete?: (modelId: string) => void;
  onCancelDownload?: (modelId: string) => void;
}

export function ModelCard({
  model,
  isSelected,
  onSelect,
  colorScheme = "purple",
  truncateDescription = false,
  accessory,
  tabStop = true,
  onDownload,
  onDelete,
  onCancelDownload,
}: ModelCardProps) {
  const { t } = useTranslation();
  const styles = COLOR_CONFIG[colorScheme];
  const isLocalMode = Boolean(onDownload);
  const isDownloaded = model.isDownloaded;
  const isDownloading = model.isDownloading;
  const modelIsCancelling = model.isCancelling ?? false;
  const isLegacy = Boolean(model.legacy);
  const isBlocked = Boolean(model.policyBlocked);
  const isSelectable = !isLegacy && !isBlocked && (!isLocalMode || (isDownloaded && !isSelected));
  const specHref = model.specUrl ? withUtm(model.specUrl, "model_spec") : undefined;

  const handleCardClick = () => {
    if (isSelectable) onSelect(model.value);
  };

  const getStatusDotClass = () => {
    if (!isLocalMode) {
      return isSelected
        ? "bg-brand-solid shadow-[0_0_6px_oklch(0.62_0.22_260/0.6)]"
        : "bg-text-secondary/30";
    }
    if (isDownloaded) {
      // Same static glow as the cloud dot — an infinite pulse here burned idle GPU.
      return isSelected
        ? "bg-brand-solid shadow-[0_0_6px_oklch(0.62_0.22_260/0.6)]"
        : "bg-green-solid shadow-[0_0_4px_rgba(34,197,94,0.5)]";
    }
    if (isDownloading) {
      return "bg-amber-solid shadow-[0_0_4px_rgba(245,158,11,0.5)]";
    }
    return "bg-text-secondary/20";
  };

  return (
    <div
      title={
        isBlocked
          ? t(model.policyRefusal?.hintKey ?? "models.policy.modelBlocked")
          : isLegacy
            ? t("models.legacyHint")
            : undefined
      }
      className={`relative w-full p-2 rounded-md border text-start transition-colors duration-200 group overflow-hidden ${
        isSelected && !isBlocked
          ? styles.selected
          : isLegacy || isBlocked
            ? LEGACY_CARD_CLASS
            : styles.default
      }`}
    >
      <button
        type="button"
        aria-label={model.label}
        aria-pressed={isSelected && !isBlocked}
        aria-disabled={isLegacy || isBlocked || undefined}
        disabled={isLocalMode && !isDownloaded}
        onClick={handleCardClick}
        tabIndex={tabStop ? undefined : -1}
        className={`absolute inset-0 w-full rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-solid ${
          isSelectable ? "" : "cursor-default!"
        }`}
      />
      <div className="flex items-center gap-1.5 pointer-events-none">
        <div
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${getStatusDotClass()} ${
            isDownloading ? "animate-[spinner-rotate_1s_linear_infinite]" : ""
          }`}
        />

        {model.icon ? (
          <img
            src={model.icon}
            alt=""
            className={`w-3.5 h-3.5 shrink-0 ${model.invertInDark ? "icon-monochrome" : ""}`}
            aria-hidden="true"
          />
        ) : (
          <Globe className="w-3.5 h-3.5 shrink-0 text-secondary" aria-hidden="true" />
        )}

        <span
          dir="ltr"
          className={cn(
            "text-sm font-semibold truncate tracking-tight",
            isLegacy ? "text-secondary" : "text-primary",
            truncateDescription && (model.description ? "shrink-0 max-w-[60%]" : "min-w-0 flex-1")
          )}
        >
          {model.label}
        </span>
        {model.description && (
          <span
            className={
              truncateDescription
                ? "text-xs text-secondary/70 truncate min-w-0 flex-1"
                : "text-xs text-secondary/70 tabular-nums shrink-0"
            }
          >
            {model.description}
          </span>
        )}
        {specHref && (
          <a
            href={specHref}
            onClick={createExternalLinkHandler(specHref)}
            className="relative z-10 pointer-events-auto inline-flex items-center gap-0.5 text-xs text-brand/80 hover:text-brand transition-colors shrink-0"
          >
            {t("models.learnMore")}
            <ExternalLink size={9} />
          </a>
        )}

        {model.recommended && !isBlocked && (
          <span className="text-xs font-medium text-brand px-1.5 py-0.5 bg-brand-solid/10 rounded-sm shrink-0">
            {t("common.recommended")}
          </span>
        )}
        {isBlocked && (
          <span className="text-xs text-secondary">
            {t(model.policyRefusal?.labelKey ?? "models.policy.notApproved")}
          </span>
        )}
        {isLegacy && (
          <span className="text-xs font-medium text-secondary px-1.5 py-0.5 bg-surface-tertiary rounded-sm shrink-0">
            {t("models.legacy")}
          </span>
        )}

        <div className="relative z-10 pointer-events-none ms-auto flex items-center gap-1.5 shrink-0">
          {accessory && <div className="pointer-events-auto">{accessory}</div>}
          {isSelected && !isBlocked && (
            <span className="text-xs font-medium text-brand px-2 py-0.5 bg-brand-solid/10 rounded-sm">
              {t("common.active")}
            </span>
          )}

          {isLocalMode && (
            <>
              {isDownloaded ? (
                <Button
                  onClick={(e) => {
                    e.stopPropagation();
                    onDelete?.(model.value);
                  }}
                  aria-label={t("common.delete")}
                  size="icon"
                  variant="ghost"
                  className={`pointer-events-auto size-6 text-secondary/70 hover:text-red-solid ${isBlocked ? "" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"} transition-[color,opacity,transform] active:scale-95`}
                >
                  <Trash2 size={12} />
                </Button>
              ) : isDownloading ? (
                <Button
                  onClick={(e) => {
                    e.stopPropagation();
                    onCancelDownload?.(model.value);
                  }}
                  disabled={modelIsCancelling}
                  size="sm"
                  variant="outline"
                  className="pointer-events-auto h-6 px-2.5 text-xs text-red border-red-solid/25 hover:bg-red-solid/8 dark:hover:bg-red-solid/10"
                >
                  <X size={11} className="me-0.5" />
                  {modelIsCancelling ? "..." : t("common.cancel")}
                </Button>
              ) : isLegacy || isBlocked ? null : (
                <Button
                  onClick={(e) => {
                    e.stopPropagation();
                    onDownload?.(model.value);
                  }}
                  size="sm"
                  variant="default"
                  className="pointer-events-auto h-6 px-2.5 text-xs"
                >
                  <Download size={11} className="me-1" />
                  {t("common.download")}
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

interface ModelCardListProps {
  models: ModelCardOption[];
  selectedModel: string;
  onModelSelect: (modelId: string) => void;
  colorScheme?: ColorScheme;
  className?: string;
  truncateDescription?: boolean;
  renderModelAccessory?: (model: ModelCardOption) => ReactNode;
  // Local model actions (optional - when provided, enables local model UI)
  onDownload?: (modelId: string) => void;
  onDelete?: (modelId: string) => void;
  onCancelDownload?: (modelId: string) => void;
}

export default function ModelCardList({
  models,
  selectedModel,
  onModelSelect,
  colorScheme = "purple",
  className = "",
  truncateDescription = false,
  renderModelAccessory,
  onDownload,
  onDelete,
  onCancelDownload,
}: ModelCardListProps) {
  const { t } = useTranslation();
  const listedModels = models.filter((model) =>
    isListedModel(model, model.value === selectedModel, model.isDownloaded)
  );

  if (listedModels.length === 0) {
    return <p className="text-sm text-secondary py-2">{t("models.noneAvailable")}</p>;
  }

  return (
    <div className={`space-y-0.5 ${className}`}>
      {listedModels.map((model) => (
        <ModelCard
          key={model.value}
          model={model}
          isSelected={selectedModel === model.value && !model.policyBlocked}
          onSelect={onModelSelect}
          colorScheme={colorScheme}
          truncateDescription={truncateDescription}
          accessory={renderModelAccessory?.(model)}
          onDownload={onDownload}
          onDelete={onDelete}
          onCancelDownload={onCancelDownload}
        />
      ))}
    </div>
  );
}
