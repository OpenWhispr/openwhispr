import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Edit3, GitFork, TextSelect, X } from "../icons";
import { cn } from "../lib/utils";
import type { ChatImageAttachment } from "../chat/types";
import type { AgentSelectionSource } from "../../utils/agentSelectionContext";

/** Selected text a request is (or was) about, quoted the way the request carries it. */
export function SelectedContextBlock({
  text,
  source,
  onRemove,
  compact = false,
  className,
}: {
  text: string;
  source?: AgentSelectionSource;
  /** Offered before the request is sent. */
  onRemove?: () => void;
  /**
   * Inside the typing layout's fixed-height composer: one line of the quote,
   * so the input line keeps its room, a shade lighter than the composer.
   */
  compact?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <div
      className={cn(
        "rounded-2xl px-3",
        compact
          ? "bg-surface-primary py-2 dark:bg-surface-tertiary"
          : "bg-surface-secondary py-2.5",
        className
      )}
    >
      <div className="flex items-center gap-1.5 text-[13px] text-secondary">
        <TextSelect size={14} className="shrink-0" />
        <span className="flex-1">{t("agentWindow.selectedContext.title")}</span>
        {onRemove && (
          <button
            type="button"
            onClick={onRemove}
            aria-label={t("agentWindow.selectedContext.remove")}
            title={t("agentWindow.selectedContext.remove")}
            className="flex size-5 items-center justify-center rounded-full transition-colors hover:bg-text-primary/10 hover:text-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-focus/40"
          >
            <X size={12} />
          </button>
        )}
      </div>
      <p
        dir="auto"
        className={cn(
          "text-[15px] leading-snug text-primary/85",
          compact ? "mt-1 line-clamp-1" : "mt-1.5 line-clamp-3"
        )}
      >
        {t(
          source === "external"
            ? "agentWindow.selectedContext.fromOtherApp"
            : "agentWindow.selectedContext.fromAnswer",
          { text }
        )}
      </p>
    </div>
  );
}

/** Where a fork came from; returns to that chat, which the fork left untouched. */
export function ForkOriginChip({ title, onOpen }: { title: string; onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={onOpen}
      className="inline-flex h-7.5 max-w-4/5 items-center gap-1.5 rounded-full border border-default bg-surface-secondary px-3 text-[13px] text-secondary transition-colors hover:bg-surface-primary dark:hover:bg-surface-tertiary hover:text-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-focus/40"
    >
      <GitFork size={14} className="shrink-0" />
      <span dir="auto" className="truncate">
        {t("chat.forkedFrom", { title })}
      </span>
    </button>
  );
}

function useAttachedScreenMeta(attachment: ChatImageAttachment) {
  const { t } = useTranslation();
  const dataUrl = `data:${attachment.mediaType};base64,${attachment.image}`;
  const title =
    attachment.cropMode === "full"
      ? t("agentWindow.attachedScreen.fullScreen")
      : t("agentWindow.attachedScreen.region");
  const modeLabel = attachment.annotated
    ? t("agentWindow.attachedScreen.annotated")
    : t("agentWindow.attachedScreen.cleanCrop");
  const dims =
    attachment.width && attachment.height ? `${attachment.width}×${attachment.height}` : null;
  const meta = dims ? `${modeLabel} · ${dims}` : modeLabel;
  return { dataUrl, title, meta };
}

/** Full-panel preview dialog for an attached screen capture. */
export function AttachedScreenLightbox({
  attachment,
  onClose,
}: {
  attachment: ChatImageAttachment;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { dataUrl, title, meta } = useAttachedScreenMeta(attachment);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
      className="fixed inset-2 z-50 flex items-center justify-center rounded-3xl bg-black/75 p-4 backdrop-blur-sm"
    >
      <div
        onClick={(event) => event.stopPropagation()}
        className="relative flex max-h-[calc(100vh-16px)] max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-2xl border border-default bg-surface-primary shadow-2xl"
      >
        <div className="flex items-center justify-between gap-3 border-b border-default/60 px-3 py-2">
          <div className="min-w-0">
            <div className="truncate text-xs font-medium text-primary">{title}</div>
            <div className="truncate text-[11px] text-secondary">{meta}</div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("agentWindow.actions.close")}
            className="flex size-6 items-center justify-center rounded-full text-secondary transition-colors hover:bg-text-primary/10 hover:text-primary"
          >
            <X size={13} />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-black/40 p-2">
          <img
            src={dataUrl}
            alt=""
            draggable={false}
            className="max-h-full max-w-full rounded-lg object-contain"
          />
        </div>
      </div>
    </div>
  );
}

/**
 * Removable screen-region attachment chip shown in the composer/modal before a
 * request is sent. Matches SelectedContextBlock's surface treatment and offers
 * a quick preview lightbox, re-select (Edit), and remove (✕).
 */
export function AttachedScreenChip({
  attachment,
  onEdit,
  onRemove,
  onRequestPreview,
  compact = false,
  className,
}: {
  attachment: ChatImageAttachment;
  onEdit?: () => void;
  onRemove?: () => void;
  /** Optional external preview handler (e.g., expand compact window to modal before showing lightbox). */
  onRequestPreview?: () => void;
  compact?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const [previewOpen, setPreviewOpen] = useState(false);
  const { dataUrl, title, meta } = useAttachedScreenMeta(attachment);

  return (
    <>
      <div
        className={cn(
          "flex items-center gap-2.5 rounded-2xl px-2.5",
          compact
            ? "bg-surface-primary py-1.5 dark:bg-surface-tertiary"
            : "bg-surface-secondary py-2",
          className
        )}
      >
        <button
          type="button"
          onClick={() => (onRequestPreview ? onRequestPreview() : setPreviewOpen(true))}
          aria-label={t("agentWindow.attachedScreen.preview")}
          title={t("agentWindow.attachedScreen.preview")}
          className={cn(
            "relative shrink-0 overflow-hidden rounded-lg border border-default/60 bg-black/10 transition-opacity hover:opacity-90 focus:outline-none focus-visible:ring-1 focus-visible:ring-focus/40",
            compact ? "h-8 w-12" : "h-9 w-14"
          )}
        >
          <img src={dataUrl} alt="" draggable={false} className="h-full w-full object-cover" />
        </button>

        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium text-primary">{title}</div>
          <div className="truncate text-[11px] text-secondary">{meta}</div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {onEdit && (
            <button
              type="button"
              onClick={onEdit}
              aria-label={t("agentWindow.attachedScreen.edit")}
              title={t("agentWindow.attachedScreen.edit")}
              className="flex size-6 items-center justify-center rounded-full text-secondary transition-colors hover:bg-text-primary/10 hover:text-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-focus/40"
            >
              <Edit3 size={12} />
            </button>
          )}
          {onRemove && (
            <button
              type="button"
              onClick={onRemove}
              aria-label={t("agentWindow.attachedScreen.remove")}
              title={t("agentWindow.attachedScreen.remove")}
              className="flex size-6 items-center justify-center rounded-full text-secondary transition-colors hover:bg-text-primary/10 hover:text-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-focus/40"
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {!onRequestPreview && previewOpen && (
        <AttachedScreenLightbox attachment={attachment} onClose={() => setPreviewOpen(false)} />
      )}
    </>
  );
}
