import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { useSettingsStore } from "../../stores/settingsStore";
import { usePolicySnapshot } from "../../hooks/usePolicy";
import { effectiveLocalHistoryEnabled } from "../../stores/policyRules";
import { useListsOwnerRevision } from "../../hooks/useListsOwnerRevision";
import {
  applyRendererImport,
  planRendererImport,
  type RendererImportPayload,
} from "../../helpers/importers/rendererImport";

export type ImportEntityKey =
  "dictionary" | "snippets" | "transcriptions" | "notes" | "appRules" | "customTransforms";

export type ImportSelectionMap = Record<ImportEntityKey, boolean>;

export interface ImportPreviewData {
  sourceId: string;
  sourceLabel: string;
  warningCount: number;
  counts: {
    dictionary: { total: number; samples: string[] };
    snippets: { total: number; samples: string[] };
    transcriptions: { total: number; newCount: number; duplicateCount: number; samples: string[] };
    notes: { total: number; newCount: number; duplicateCount: number; samples: string[] };
    appRules: { total: number; samples: string[] };
    customTransforms: { total: number; samples: string[] };
  };
  rendererItems: RendererImportPayload;
}

export interface ImportDoneSummary {
  sourceId: string;
  dictionaryAdded: number;
  snippetsAdded: number;
  transcriptionsAdded: number;
  notesAdded: number;
  appRulesAdded: number;
  customTransformsAdded: number;
  skipped: number;
}

export type CompetitorImportState =
  | { phase: "idle" }
  | { phase: "picking"; sourceId: string; mode: "auto" | "pick"; pickDirectory: boolean }
  | { phase: "preview"; preview: ImportPreviewData; selection: ImportSelectionMap }
  | { phase: "importing"; preview: ImportPreviewData; selection: ImportSelectionMap }
  | { phase: "done"; summary: ImportDoneSummary };

const DEFAULT_SELECTION: ImportSelectionMap = {
  dictionary: true,
  snippets: true,
  transcriptions: true,
  notes: true,
  appRules: true,
  customTransforms: true,
};

function errorKeyForCode(code?: string): string {
  switch (code) {
    case "EMPTY_FILE":
      return "settings.competitorImport.error.EMPTY_FILE";
    case "FILE_TOO_LARGE":
      return "settings.competitorImport.error.FILE_TOO_LARGE";
    case "TOO_MANY_FILES":
      return "settings.competitorImport.error.TOO_MANY_FILES";
    case "INVALID_JSON":
    case "INVALID_YAML":
    case "HEADERS_UNRECOGNIZED":
    case "UNSUPPORTED_XML":
    case "UNRECOGNIZED_FORMAT":
      return "settings.competitorImport.error.UNRECOGNIZED_FORMAT";
    case "NO_DATA_ROWS":
      return "settings.competitorImport.error.NO_DATA_ROWS";
    case "ACCOUNT_CHANGED":
      return "settings.competitorImport.error.ACCOUNT_CHANGED";
    case "ACCESS_DENIED":
      return "settings.competitorImport.error.ACCESS_DENIED";
    case "LOCAL_HISTORY_DISABLED":
      return "settings.competitorImport.error.LOCAL_HISTORY_DISABLED";
    default:
      return "settings.competitorImport.error.generic";
  }
}

export function useCompetitorImport(options?: {
  defaultSelection?: Partial<ImportSelectionMap>;
  onError?: (title: string, description: string) => void;
  onComplete?: (summary: ImportDoneSummary) => void;
}) {
  const { t } = useTranslation();
  const listsOwner = useListsOwnerRevision();
  const listsOwnerRef = useRef(listsOwner);
  listsOwnerRef.current = listsOwner;

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const mountedRef = useRef(true);
  const previewListsOwnerRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);

  const policyState = usePolicySnapshot();
  const storeSlices = useSettingsStore(
    useShallow((s) => ({
      customDictionary: s.customDictionary,
      snippets: s.snippets,
      appDictationRules: s.appDictationRules,
      customTransforms: s.customTransforms,
      dataRetentionEnabled: s.dataRetentionEnabled,
    }))
  );
  const localHistoryAllowed = effectiveLocalHistoryEnabled(
    policyState,
    storeSlices.dataRetentionEnabled
  );

  const [state, setState] = useState<CompetitorImportState>({ phase: "idle" });

  // Cancel any staged main-process preview when unmounting so large bundles don't leak.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (previewListsOwnerRef.current !== null) {
        previewListsOwnerRef.current = null;
        void window.electronAPI?.importerCancel?.();
      }
    };
  }, []);

  // Account/workspace change invalidates any open preview so Account A's bundle never commits to Account B.
  useEffect(() => {
    if (previewListsOwnerRef.current !== null && previewListsOwnerRef.current !== listsOwner) {
      previewListsOwnerRef.current = null;
      void window.electronAPI?.importerCancel?.();
      setState((prev) => (prev.phase === "preview" ? { phase: "idle" } : prev));
    }
  }, [listsOwner]);

  const reportError = useCallback(
    (code?: string) => {
      if (!mountedRef.current) return;
      optionsRef.current?.onError?.(
        t("settings.competitorImport.error.title"),
        t(errorKeyForCode(code))
      );
    },
    [t]
  );

  const startImport = useCallback(
    async (sourceId: string, mode: "auto" | "pick" = "pick", pickDirectory = false) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      const ownerAtStart = listsOwnerRef.current;
      setState({ phase: "picking", sourceId, mode, pickDirectory });

      try {
        let result = await window.electronAPI?.importerPreview?.({
          sourceId,
          mode,
          pickDirectory,
        });

        // Graceful missing auto-detect fallback to native file/folder picker.
        if (result && !result.canceled && !result.success && result.needsPicker) {
          if (!mountedRef.current) return;
          if (listsOwnerRef.current !== ownerAtStart) {
            setState({ phase: "idle" });
            return;
          }
          result = await window.electronAPI?.importerPreview?.({
            sourceId,
            mode: "pick",
            pickDirectory,
          });
        }

        if (!mountedRef.current) {
          if (result && !result.canceled && result.success) {
            void window.electronAPI?.importerCancel?.();
          }
          return;
        }
        if (listsOwnerRef.current !== ownerAtStart) {
          if (result && !result.canceled && result.success) {
            void window.electronAPI?.importerCancel?.();
          }
          setState({ phase: "idle" });
          return;
        }
        if (!result || result.canceled) {
          setState({ phase: "idle" });
          return;
        }
        if (!result.success || !result.counts || !result.rendererItems) {
          setState({ phase: "idle" });
          reportError(result.error);
          return;
        }

        const counts = localHistoryAllowed
          ? result.counts
          : {
              ...result.counts,
              transcriptions: { total: 0, newCount: 0, duplicateCount: 0, samples: [] },
            };

        const remainingTotal =
          counts.dictionary.total +
          counts.snippets.total +
          counts.notes.total +
          counts.transcriptions.total +
          counts.appRules.total +
          counts.customTransforms.total;
        if (remainingTotal === 0) {
          void window.electronAPI?.importerCancel?.();
          setState({ phase: "idle" });
          reportError(
            !localHistoryAllowed && result.counts.transcriptions.total > 0
              ? "LOCAL_HISTORY_DISABLED"
              : "EMPTY_FILE"
          );
          return;
        }

        const preview: ImportPreviewData = {
          sourceId: result.sourceId ?? sourceId,
          sourceLabel: result.sourceLabel ?? sourceId,
          warningCount: result.warningCount ?? 0,
          counts,
          rendererItems: result.rendererItems,
        };
        previewListsOwnerRef.current = ownerAtStart;
        const initialSelection: ImportSelectionMap = {
          ...DEFAULT_SELECTION,
          ...(optionsRef.current?.defaultSelection ?? {}),
          ...(localHistoryAllowed ? {} : { transcriptions: false }),
        };
        setState({ phase: "preview", preview, selection: initialSelection });
      } catch {
        if (mountedRef.current) {
          setState({ phase: "idle" });
          reportError();
        }
      } finally {
        inFlightRef.current = false;
      }
    },
    [reportError, localHistoryAllowed]
  );

  const toggleEntity = useCallback((key: ImportEntityKey) => {
    setState((prev) => {
      if (prev.phase !== "preview") return prev;
      return {
        ...prev,
        selection: { ...prev.selection, [key]: !prev.selection[key] },
      };
    });
  }, []);

  const closeDialog = useCallback(() => {
    setState((prev) => {
      if (prev.phase === "importing") return prev;
      if (prev.phase === "preview") {
        previewListsOwnerRef.current = null;
        void window.electronAPI?.importerCancel?.();
      }
      return { phase: "idle" };
    });
  }, []);

  const previewItems =
    state.phase === "preview" || state.phase === "importing" ? state.preview.rendererItems : null;

  const rendererPlan = useMemo(() => {
    if (!previewItems) return null;
    return planRendererImport(previewItems, storeSlices);
  }, [previewItems, storeSlices]);

  const confirmImport = useCallback(async () => {
    if (state.phase !== "preview" || inFlightRef.current) return;
    const ownerAtCommit = previewListsOwnerRef.current;
    if (ownerAtCommit !== listsOwnerRef.current) {
      previewListsOwnerRef.current = null;
      void window.electronAPI?.importerCancel?.();
      setState({ phase: "idle" });
      reportError("ACCOUNT_CHANGED");
      return;
    }

    inFlightRef.current = true;
    const { preview, selection } = state;
    const effectiveSelection: ImportSelectionMap = localHistoryAllowed
      ? selection
      : { ...selection, transcriptions: false };
    setState({ phase: "importing", preview, selection: effectiveSelection });

    try {
      const result = await window.electronAPI?.importerCommit?.(effectiveSelection);
      previewListsOwnerRef.current = null;
      if (!mountedRef.current) return;
      if (!result?.success) {
        setState({ phase: "idle" });
        reportError(result?.error);
        return;
      }
      if (ownerAtCommit !== listsOwnerRef.current) {
        setState({ phase: "idle" });
        reportError("ACCOUNT_CHANGED");
        return;
      }

      // Read live store snapshot right before applying so concurrent sync updates aren't clobbered.
      const freshStore = useSettingsStore.getState();
      const applied = applyRendererImport(
        result.rendererPayload ?? {},
        freshStore,
        ownerAtCommit ?? undefined
      );
      const notesAdded = result.notes?.imported ?? 0;
      const transcriptionsAdded = result.transcriptions?.imported ?? 0;
      const skipped = (result.notes?.skipped ?? 0) + (result.transcriptions?.skipped ?? 0);

      if (notesAdded > 0) {
        void import("../../stores/noteStore.js")
          .then(({ reloadNotesAfterImport }) => reloadNotesAfterImport())
          .catch(() => {});
      }
      if (transcriptionsAdded > 0) {
        void import("../../stores/transcriptionStore")
          .then(({ initializeTranscriptions }) => initializeTranscriptions())
          .catch(() => {});
      }
      if (notesAdded > 0 || transcriptionsAdded > 0) {
        void import("../../services/SyncService.js")
          .then(({ syncService }) => syncService.requestSyncAll("manual"))
          .catch(() => {});
      }

      const summary: ImportDoneSummary = {
        sourceId: preview.sourceId,
        dictionaryAdded: applied.dictionaryAdded,
        snippetsAdded: applied.snippetsAdded,
        transcriptionsAdded,
        notesAdded,
        appRulesAdded: applied.appRulesAdded,
        customTransformsAdded: applied.customTransformsAdded,
        skipped,
      };
      setState({ phase: "done", summary });
      optionsRef.current?.onComplete?.(summary);
    } catch {
      previewListsOwnerRef.current = null;
      if (mountedRef.current) {
        setState({ phase: "idle" });
        reportError();
      }
    } finally {
      inFlightRef.current = false;
    }
  }, [state, reportError, localHistoryAllowed]);

  return {
    state,
    rendererPlan,
    startImport,
    toggleEntity,
    confirmImport,
    closeDialog,
  };
}
