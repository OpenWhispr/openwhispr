import React from "react";
import { useTranslation } from "react-i18next";
import { Check, Loader2 } from "../icons";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { cn } from "../lib/utils";
import type { RendererImportPlan } from "../../helpers/importers/rendererImport";
import type { CompetitorImportState, ImportEntityKey } from "./useCompetitorImport";

interface ImportPreviewDialogProps {
  state: CompetitorImportState;
  rendererPlan: RendererImportPlan | null;
  onToggleEntity: (key: ImportEntityKey) => void;
  onConfirm: () => void;
  onClose: () => void;
  /** Optional z-index override (e.g. `z-[70]` above onboarding window chrome). */
  contentClassName?: string;
  overlayClassName?: string;
}

interface EntityRowInfo {
  key: ImportEntityKey;
  newCount: number;
  skippedCount: number;
  overLimitCount: number;
  samples: string[];
}

export default function ImportPreviewDialog({
  state,
  rendererPlan,
  onToggleEntity,
  onConfirm,
  onClose,
  contentClassName,
  overlayClassName,
}: ImportPreviewDialogProps): React.ReactElement {
  const { t } = useTranslation();

  const open = state.phase === "preview" || state.phase === "importing" || state.phase === "done";
  const importing = state.phase === "importing";

  let body: React.ReactNode = null;

  if (state.phase === "done") {
    const { summary } = state;
    const importedParts = [
      summary.dictionaryAdded > 0 &&
        t("settings.competitorImport.summary.dictionary", { count: summary.dictionaryAdded }),
      summary.snippetsAdded > 0 &&
        t("settings.competitorImport.summary.snippets", { count: summary.snippetsAdded }),
      summary.notesAdded > 0 &&
        t("settings.competitorImport.summary.notes", { count: summary.notesAdded }),
      summary.transcriptionsAdded > 0 &&
        t("settings.competitorImport.summary.transcriptions", {
          count: summary.transcriptionsAdded,
        }),
      summary.appRulesAdded > 0 &&
        t("settings.competitorImport.summary.appRules", { count: summary.appRulesAdded }),
      summary.customTransformsAdded > 0 &&
        t("settings.competitorImport.summary.customTransforms", {
          count: summary.customTransformsAdded,
        }),
    ].filter(Boolean) as string[];

    body = (
      <>
        <DialogHeader>
          <DialogTitle>{t("settings.competitorImport.done.title")}</DialogTitle>
          <DialogDescription>
            {importedParts.length > 0
              ? t("settings.competitorImport.done.summary", {
                  items: importedParts.join(", "),
                })
              : t("settings.competitorImport.done.nothingAdded")}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button size="sm" onClick={onClose}>
            {t("common.close")}
          </Button>
        </DialogFooter>
      </>
    );
  } else if (state.phase === "preview" || state.phase === "importing") {
    const { preview, selection } = state;
    const rows: EntityRowInfo[] = [];

    if (preview.counts.dictionary.total > 0 && rendererPlan) {
      rows.push({
        key: "dictionary",
        newCount: rendererPlan.dictionary.add.length,
        skippedCount: rendererPlan.dictionary.skipped,
        overLimitCount: rendererPlan.dictionary.overLimit,
        samples: rendererPlan.dictionary.add.slice(0, 3),
      });
    }
    if (preview.counts.snippets.total > 0 && rendererPlan) {
      rows.push({
        key: "snippets",
        newCount: rendererPlan.snippets.add.length,
        skippedCount: rendererPlan.snippets.skipped,
        overLimitCount: 0,
        samples: rendererPlan.snippets.add.slice(0, 3).map((s) => s.trigger),
      });
    }
    if (preview.counts.notes.total > 0) {
      rows.push({
        key: "notes",
        newCount: preview.counts.notes.newCount,
        skippedCount: preview.counts.notes.duplicateCount,
        overLimitCount: 0,
        samples: preview.counts.notes.samples.slice(0, 3),
      });
    }
    if (preview.counts.transcriptions.total > 0) {
      rows.push({
        key: "transcriptions",
        newCount: preview.counts.transcriptions.newCount,
        skippedCount: preview.counts.transcriptions.duplicateCount,
        overLimitCount: 0,
        samples: preview.counts.transcriptions.samples.slice(0, 3),
      });
    }
    if (preview.counts.appRules.total > 0 && rendererPlan) {
      rows.push({
        key: "appRules",
        newCount: rendererPlan.appRules.add.length,
        skippedCount: rendererPlan.appRules.skipped,
        overLimitCount: rendererPlan.appRules.overLimit,
        samples: rendererPlan.appRules.add.slice(0, 3).map((r) => r.name),
      });
    }
    if (preview.counts.customTransforms.total > 0 && rendererPlan) {
      rows.push({
        key: "customTransforms",
        newCount: rendererPlan.customTransforms.add.length,
        skippedCount: rendererPlan.customTransforms.skipped,
        overLimitCount: rendererPlan.customTransforms.overLimit,
        samples: rendererPlan.customTransforms.add.slice(0, 3).map((tr) => tr.name),
      });
    }

    const totalAvailableNew = rows.reduce((sum, row) => sum + row.newCount, 0);
    const totalOverLimit = rows.reduce((sum, row) => sum + row.overLimitCount, 0);
    const totalSelectedNew = rows.reduce(
      (sum, row) => sum + (selection[row.key] ? row.newCount : 0),
      0
    );

    const descriptionText =
      totalAvailableNew === 0
        ? totalOverLimit > 0
          ? t("settings.competitorImport.preview.allOverLimit")
          : t("settings.competitorImport.preview.nothingNew")
        : totalSelectedNew === 0
          ? t("settings.competitorImport.preview.selectAtLeastOne")
          : t("settings.competitorImport.preview.description", {
              fileName: preview.sourceLabel,
            });

    body = (
      <>
        <DialogHeader className="min-w-0 pe-8">
          <DialogTitle className="break-words">
            {t("settings.competitorImport.preview.title", {
              source: t(`settings.competitorImport.sources.${preview.sourceId}.name`, {
                defaultValue: preview.sourceId,
              }),
            })}
          </DialogTitle>
          <DialogDescription className="line-clamp-2 break-words">
            {descriptionText}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[55vh] space-y-2 overflow-y-auto py-1">
          {rows.map((row) => {
            const checked = selection[row.key] && row.newCount > 0;
            return (
              <button
                key={row.key}
                type="button"
                role="checkbox"
                aria-checked={checked}
                disabled={importing || row.newCount === 0}
                onClick={() => onToggleEntity(row.key)}
                className="flex w-full items-start gap-2.5 rounded-lg border border-default/70 bg-surface-secondary/35 px-3 py-2 text-start transition-colors hover:bg-surface-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-default disabled:opacity-60"
              >
                <span
                  aria-hidden="true"
                  className={
                    checked
                      ? "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded bg-brand-solid text-white"
                      : "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border border-default bg-surface-primary"
                  }
                >
                  {checked && <Check className="size-3" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center justify-between gap-2 text-xs font-medium text-primary">
                    <span>{t(`settings.competitorImport.entities.${row.key}`)}</span>
                    <span className="tabular-nums text-secondary">
                      {t("settings.competitorImport.preview.newCount", { count: row.newCount })}
                    </span>
                  </span>
                  {(row.skippedCount > 0 || row.overLimitCount > 0) && (
                    <span className="mt-0.5 block text-[11px] text-secondary/80">
                      {[
                        row.skippedCount > 0 &&
                          t("settings.competitorImport.preview.duplicates", {
                            count: row.skippedCount,
                          }),
                        row.overLimitCount > 0 &&
                          t("settings.competitorImport.preview.overLimit", {
                            count: row.overLimitCount,
                          }),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  )}
                  {row.samples.length > 0 && (
                    <span className="mt-1 block truncate text-[11px] text-secondary/70">
                      {row.samples.join(", ")}
                    </span>
                  )}
                </span>
              </button>
            );
          })}

          {preview.warningCount > 0 && (
            <p className="text-[11px] text-secondary/80">
              {t("settings.competitorImport.preview.warnings", {
                count: preview.warningCount,
              })}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" disabled={importing} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            size="sm"
            disabled={importing || totalSelectedNew === 0}
            aria-label={
              importing
                ? t("settings.competitorImport.preview.importing")
                : t("settings.competitorImport.preview.confirm", { count: totalSelectedNew })
            }
            onClick={onConfirm}
          >
            {importing ? (
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>{t("settings.competitorImport.preview.importing")}</span>
              </span>
            ) : (
              t("settings.competitorImport.preview.confirm", { count: totalSelectedNew })
            )}
          </Button>
        </DialogFooter>
      </>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !importing) onClose();
      }}
    >
      <DialogContent
        hideCloseButton={importing}
        onEscapeKeyDown={(event) => {
          if (importing) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (importing) event.preventDefault();
        }}
        overlayClassName={overlayClassName}
        className={cn("sm:max-w-md", contentClassName)}
      >
        {body}
      </DialogContent>
    </Dialog>
  );
}
