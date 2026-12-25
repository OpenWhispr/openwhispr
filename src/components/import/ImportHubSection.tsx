import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, Sparkles } from "../icons";
import { Button } from "../ui/button";
import { SectionHeader, SettingsPanel, SettingsPanelRow, SettingsRow } from "../ui/SettingsSection";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { getCachedPlatform } from "../../utils/platform";
import { IMPORT_SOURCES, type ImportSourceCategory } from "../../helpers/importers/types";
import ImportPreviewDialog from "./ImportPreviewDialog";
import { useCompetitorImport } from "./useCompetitorImport";

interface ImportHubSectionProps {
  showAlertDialog: (options: { title: string; description?: string }) => void;
}

export default function ImportHubSection({
  showAlertDialog,
}: ImportHubSectionProps): React.ReactElement {
  const { t } = useTranslation();
  const platform = getCachedPlatform();
  const isMac = platform === "darwin";
  const [category, setCategory] = useState<ImportSourceCategory>("dictation");
  const [detectedIds, setDetectedIds] = useState<string[]>([]);

  const { state, rendererPlan, startImport, toggleEntity, confirmImport, closeDialog } =
    useCompetitorImport({
      onError: (title, description) => showAlertDialog({ title, description }),
    });

  useEffect(() => {
    let cancelled = false;
    void window.electronAPI
      ?.importerDetectInstalled?.()
      .then((res) => {
        if (!cancelled && res?.success && Array.isArray(res.detected)) {
          setDetectedIds(res.detected.map((entry) => entry.sourceId));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const detectedSet = useMemo(() => new Set(detectedIds), [detectedIds]);

  const visibleSources = useMemo(() => {
    return IMPORT_SOURCES.filter((source) => {
      if (source.category !== category) return false;
      if ("platforms" in source && source.platforms && !source.platforms.includes(platform)) {
        return false;
      }
      return true;
    });
  }, [category, platform]);

  const detectedSources = useMemo(() => {
    return IMPORT_SOURCES.filter((source) => detectedSet.has(source.id));
  }, [detectedSet]);

  const picking = state.phase === "picking" ? state : null;
  const isBusyButton = (sourceId: string, mode: "auto" | "pick", pickDirectory = false) =>
    picking !== null &&
    picking.sourceId === sourceId &&
    picking.mode === mode &&
    picking.pickDirectory === pickDirectory;

  return (
    <div className="space-y-4">
      <SectionHeader
        title={t("settings.competitorImport.title")}
        description={t("settings.competitorImport.description")}
      />

      {detectedSources.length > 0 && (
        <SettingsPanel>
          <SettingsPanelRow>
            <div className="flex flex-col gap-2.5 py-0.5">
              <div className="flex items-center gap-1.5 text-xs font-medium text-primary">
                <Sparkles className="h-3.5 w-3.5 text-brand-solid" />
                <span>{t("settings.competitorImport.detectedHeading")}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {detectedSources.map((source) => {
                  const busy = isBusyButton(source.id, "auto");
                  return (
                    <Button
                      key={source.id}
                      variant="outline"
                      size="sm"
                      className="h-7 gap-1.5 text-xs"
                      disabled={picking !== null}
                      onClick={() => void startImport(source.id, "auto")}
                    >
                      {busy && <Loader2 className="h-3 w-3 animate-spin" />}
                      <span>
                        {t("settings.competitorImport.quickImport", {
                          source: t(`settings.competitorImport.sources.${source.id}.name`),
                        })}
                      </span>
                    </Button>
                  );
                })}
              </div>
            </div>
          </SettingsPanelRow>
        </SettingsPanel>
      )}

      <Tabs
        value={category}
        onValueChange={(next) => setCategory(next === "notes" ? "notes" : "dictation")}
      >
        <TabsList className="h-8">
          <TabsTrigger value="dictation" className="text-xs">
            {t("settings.competitorImport.tabs.dictation")}
          </TabsTrigger>
          <TabsTrigger value="notes" className="text-xs">
            {t("settings.competitorImport.tabs.notes")}
          </TabsTrigger>
        </TabsList>

        <TabsContent value={category} className="mt-4">
          <SettingsPanel>
            {visibleSources.map((source) => {
              const isDetected = detectedSet.has(source.id);
              const hasDirectAuto =
                "directAutoImport" in source && source.directAutoImport === true;
              const canAutoImport = isDetected || hasDirectAuto;
              const isFileOrDir = source.pickerMode === "fileOrDir";
              const showDualDesktopPickers = isFileOrDir && !isMac;

              return (
                <SettingsPanelRow key={source.id}>
                  <SettingsRow
                    label={t(`settings.competitorImport.sources.${source.id}.name`)}
                    description={
                      isDetected ? (
                        <>
                          <span className="me-1.5 inline-flex h-4 items-center rounded-full bg-surface-secondary px-1.5 align-middle text-[10px] font-medium text-primary/80">
                            {t("settings.competitorImport.detectedBadge")}
                          </span>
                          {t(`settings.competitorImport.sources.${source.id}.howTo`)}
                        </>
                      ) : (
                        t(`settings.competitorImport.sources.${source.id}.howTo`)
                      )
                    }
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      {canAutoImport && (
                        <Button
                          variant="default"
                          size="sm"
                          className="h-7 gap-1.5 text-xs"
                          disabled={picking !== null}
                          onClick={() => void startImport(source.id, "auto")}
                        >
                          {isBusyButton(source.id, "auto") && (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          )}
                          <span>{t("settings.competitorImport.autoImport")}</span>
                        </Button>
                      )}
                      {showDualDesktopPickers ? (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 gap-1.5 text-xs"
                            disabled={picking !== null}
                            onClick={() => void startImport(source.id, "pick", true)}
                          >
                            {isBusyButton(source.id, "pick", true) && (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            )}
                            <span>{t("settings.competitorImport.chooseFolder")}</span>
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 gap-1.5 text-xs"
                            disabled={picking !== null}
                            onClick={() => void startImport(source.id, "pick", false)}
                          >
                            {isBusyButton(source.id, "pick", false) && (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            )}
                            <span>{t("settings.competitorImport.chooseFile")}</span>
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 gap-1.5 text-xs"
                          disabled={picking !== null}
                          onClick={() => void startImport(source.id, "pick", false)}
                        >
                          {isBusyButton(source.id, "pick", false) && (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          )}
                          <span>
                            {source.pickerMode === "directory"
                              ? t("settings.competitorImport.chooseFolder")
                              : isFileOrDir
                                ? t("settings.competitorImport.chooseFileOrFolder")
                                : t("settings.competitorImport.chooseFile")}
                          </span>
                        </Button>
                      )}
                    </div>
                  </SettingsRow>
                </SettingsPanelRow>
              );
            })}
          </SettingsPanel>
        </TabsContent>
      </Tabs>

      <ImportPreviewDialog
        state={state}
        rendererPlan={rendererPlan}
        onToggleEntity={toggleEntity}
        onConfirm={() => void confirmImport()}
        onClose={closeDialog}
      />
    </div>
  );
}
