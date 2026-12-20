// Runs the "We recommend these settings" downloads one at a time through the
// app's existing download machinery: useModelDownload for the models (errors
// shown on the row, not in a dialog). localSetupDownloadState decides what runs next; this hook
// only starts the item it names and reports back. Unmounting (Back) cancels the
// item in flight and starts nothing else; models that already finished stay on
// disk. Proceed instead hands what is left over (handOff), and it finishes in the
// background with the tray showing its progress.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  enabledDownloads,
  type LocalSetupDownload,
  type LocalSetupPlan,
  type LocalSetupRowId,
  type LocalSetupSwitches,
} from "../../config/localSetup";
import { useModelDownload } from "../../hooks/useModelDownload";
import logger from "../../utils/logger";
import {
  type LocalSetupItemState,
  activeItem,
  allEnabledDone,
  createLocalSetupDownloadState,
  failedItem,
  isQueued,
  localSetupItemKey,
  reduce,
  rowPercent,
  rowStatus,
  type RowStatus,
} from "./localSetupDownloadState";
import {
  claimLocalSetupDownload,
  handOverLocalSetupDownload,
  releaseLocalSetupDownload,
  runLocalSetupHandOff,
} from "./localSetupDownloadClaims";
import { readLocalModelInventory, recordPendingLocalModelFailure } from "./pendingLocalModels";

export interface LocalSetupRowProgress {
  status: RowStatus;
  percent: number;
  /** Why a failed row's download failed, when the download said. */
  error?: string;
}

type OptionalRowId = Exclude<LocalSetupRowId, "dictation">;

export interface LocalSetupHandOff {
  /** Switched on, with the model on disk: written on at Proceed. */
  ready: LocalSetupSwitches;
  /** Switched on, with the model still on its way: turned on once it lands. */
  pending: OptionalRowId[];
  /**
   * Keeps the transfer in flight and the rest of the queue going after the step
   * is gone; onModelReady runs as each model lands.
   */
  continueInBackground: (onModelReady: (item: LocalSetupDownload) => void) => void;
}

const ROW_IDS: LocalSetupRowId[] = ["dictation", "cleanup", "assistant"];

type ModelDownloader = Pick<
  ReturnType<typeof useModelDownload>,
  "downloadModel" | "cancelDownload" | "downloads" | "downloadErrors"
>;
type Downloaders = Record<LocalSetupDownload["kind"], ModelDownloader>;

/** Keys (localSetupItemKey) of every model already on disk. */
export async function readLocalSetupInventory(): Promise<string[]> {
  const { whisper, parakeet, llm } = await readLocalModelInventory();
  const keys: string[] = [];
  for (const model of whisper ?? []) {
    if (model.downloaded) keys.push(localSetupItemKey({ kind: "whisper", id: model.model }));
  }
  for (const model of parakeet ?? []) {
    if (model.downloaded) keys.push(localSetupItemKey({ kind: "parakeet", id: model.model }));
  }
  for (const model of llm ?? []) {
    if (model.isDownloaded) keys.push(localSetupItemKey({ kind: "llm", id: model.id }));
  }
  return keys;
}

async function downloadItem(item: LocalSetupDownload, downloaders: Downloaders): Promise<boolean> {
  return downloaders[item.kind].downloadModel(item.id);
}

// After Proceed the step is gone, so its useModelDownload instances are too: a
// model downloads straight over IPC, and the tray shows its progress and errors.
export async function downloadInBackground(
  item: Pick<LocalSetupDownload, "kind" | "id">
): Promise<boolean> {
  const api = window.electronAPI;
  const result =
    item.kind === "whisper"
      ? await api?.downloadWhisperModel?.(item.id)
      : item.kind === "parakeet"
        ? await api?.downloadParakeetModel?.(item.id)
        : await api?.modelDownload?.(item.id);
  if (result?.success === true) return true;
  logger.warn(
    "Local setup background download failed",
    { kind: item.kind, id: item.id, error: result?.error ?? "no result" },
    "onboarding"
  );
  if (result?.code !== "DOWNLOAD_IN_PROGRESS") recordPendingLocalModelFailure(item.id);
  return false;
}

async function finishInBackground(
  steps: Array<{ item: LocalSetupDownload; result?: Promise<boolean> }>,
  onModelReady: (item: LocalSetupDownload) => void
): Promise<void> {
  for (const { item, result } of steps) {
    const ok = await (result ?? downloadInBackground(item)).catch(() => false);
    if (ok) onModelReady(item);
    // The transfer already in flight at Proceed reports here; the rest count themselves.
    if (result && !ok) recordPendingLocalModelFailure(item.id);
  }
}

export function useLocalSetupDownloads(
  plan: LocalSetupPlan,
  switches: LocalSetupSwitches
): {
  rows: Record<LocalSetupRowId, LocalSetupRowProgress>;
  started: boolean;
  allDone: boolean;
  /** Keys (localSetupItemKey) of every item the inventory found on disk. */
  onDisk: string[];
  /** False until the first inventory read has answered. */
  inventoryLoaded: boolean;
  start: () => void;
  retry: (rowId: LocalSetupRowId) => void;
  handOff: () => LocalSetupHandOff;
} {
  const whisper = useModelDownload({ modelType: "whisper", showErrorDialog: false });
  const parakeet = useModelDownload({ modelType: "parakeet", showErrorDialog: false });
  const llm = useModelDownload({ modelType: "llm", showErrorDialog: false });
  const downloadersRef = useRef<Downloaders>({ whisper, parakeet, llm });
  useEffect(() => {
    downloadersRef.current = { whisper, parakeet, llm };
  });

  const { cleanup, assistant } = switches;
  const queueRows = useMemo(
    () => enabledDownloads(plan, { cleanup, assistant }),
    [plan, cleanup, assistant]
  );
  const [state, dispatch] = useReducer(reduce, queueRows, createLocalSetupDownloadState);
  useEffect(() => {
    dispatch({ type: "configure", rows: queueRows });
  }, [queueRows]);

  const [inventoryLoaded, setInventoryLoaded] = useState(false);
  useEffect(() => {
    let disposed = false;
    void readLocalSetupInventory().then((onDisk) => {
      if (disposed) return;
      dispatch({ type: "inventory", onDisk });
      setInventoryLoaded(true);
    });
    return () => {
      disposed = true;
    };
  }, []);

  // The item in flight, with its request. Cleared on unmount, so a result that
  // lands after Back is dropped.
  const runningRef = useRef<{
    item: LocalSetupDownload;
    run: number;
    result: Promise<boolean>;
  } | null>(null);
  const cancelledRef = useRef(false);
  // Proceed took the downloads over: unmounting leaves them running.
  const handedOffRef = useRef(false);
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  });
  // A model request that came back false: the run whose outcome waits on the next
  // render (state, and a ref for unmount), and the run found joined to a transfer
  // of the same model already under way.
  const [unsettledRun, setUnsettledRun] = useState<number | null>(null);
  const unsettledRunRef = useRef<number | null>(null);
  const joinedRunRef = useRef<number | null>(null);

  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      // Back: stop the transfer in flight and start nothing else. Its tray claim is
      // released when the transfer settles, not here: a cancel can't stop an
      // archive mid-unpack, and a late error must not open a tray row.
      cancelledRef.current = true;
      const running = runningRef.current;
      runningRef.current = null;
      if (!running || handedOffRef.current) return;
      // A request that already came back has nothing left to settle and release it.
      if (unsettledRunRef.current === running.run) releaseLocalSetupDownload(running.item);
      void downloadersRef.current[running.item.kind].cancelDownload(running.item.id);
    };
  }, []);

  const run = state.active?.run ?? null;
  const current = activeItem(state);
  useEffect(() => {
    if (run === null || !current || runningRef.current?.run === run) return;
    if (cancelledRef.current) return;
    const item: LocalSetupDownload = { kind: current.kind, id: current.id, bytes: current.bytes };
    claimLocalSetupDownload(item);
    const result = downloadItem(item, downloadersRef.current).catch((error) => {
      logger.warn(
        "Local setup download failed",
        { kind: item.kind, id: item.id, error },
        "onboarding"
      );
      return false;
    });
    runningRef.current = { item, run, result };
    void result.then((ok) => {
      if (handedOffRef.current) return;
      if (cancelledRef.current || runningRef.current?.run !== run) {
        releaseLocalSetupDownload(item);
        return;
      }
      if (ok) {
        releaseLocalSetupDownload(item);
        runningRef.current = null;
        dispatch({ type: "complete", run });
        return;
      }
      // Failed, or refused because this model is already downloading: the next
      // render shows which (see the effect below).
      unsettledRunRef.current = run;
      setUnsettledRun(run);
    });
  }, [current, run]);

  // Progress for a model comes from its useModelDownload instance.
  const modelStatus = current
    ? { whisper, parakeet, llm }[current.kind].downloads[current.id]
    : undefined;
  const phase = modelStatus?.phase;
  const progress = modelStatus?.progress ?? 0;
  useEffect(() => {
    if (run === null || !phase) return;
    dispatch(
      phase === "installing"
        ? { type: "installing", run }
        : { type: "progress", run, percent: progress }
    );
  }, [phase, progress, run]);

  // A model request that came back false. If the model is still listed as
  // downloading, the request joined a transfer already under way (an older build's,
  // or one still winding down): its progress shows on the row, and once it ends the
  // row is done only if the model is now on disk. Otherwise the request failed.
  const downloading = !!modelStatus;
  useEffect(() => {
    if (unsettledRun === null || unsettledRun !== run || !current) return;
    if (downloading) {
      joinedRunRef.current = run;
      return;
    }
    const item = runningRef.current?.item;
    const finish = (ok: boolean): void => {
      if (cancelledRef.current || runningRef.current?.run !== run) return;
      if (item) releaseLocalSetupDownload(item);
      runningRef.current = null;
      unsettledRunRef.current = null;
      setUnsettledRun(null);
      dispatch({ type: ok ? "complete" : "fail", run });
    };
    if (joinedRunRef.current !== run) {
      finish(false);
      return;
    }
    const key = localSetupItemKey(current);
    void readLocalSetupInventory().then((onDisk) => finish(onDisk.includes(key)));
  }, [current, downloading, run, unsettledRun]);

  const whisperErrors = whisper.downloadErrors;
  const parakeetErrors = parakeet.downloadErrors;
  const llmErrors = llm.downloadErrors;
  const rows = useMemo(() => {
    const errors = { whisper: whisperErrors, parakeet: parakeetErrors, llm: llmErrors };
    const out = {} as Record<LocalSetupRowId, LocalSetupRowProgress>;
    for (const rowId of ROW_IDS) {
      if (state.rows.some((row) => row.rowId === rowId)) {
        const failed = failedItem(state, rowId);
        out[rowId] = {
          status: rowStatus(state, rowId),
          percent: rowPercent(state, rowId),
          error: failed ? errors[failed.kind][failed.id] : undefined,
        };
        continue;
      }
      // Switched off, unavailable or hidden: never queued, but its model may be on disk.
      const planRow = plan.rows.find((row) => row.id === rowId);
      const onDisk = !!planRow && state.onDisk.includes(localSetupItemKey(planRow.download));
      out[rowId] = { status: onDisk ? "done" : "waiting", percent: onDisk ? 100 : 0 };
    }
    return out;
  }, [llmErrors, parakeetErrors, plan, state, whisperErrors]);

  const start = useCallback(() => dispatch({ type: "start" }), []);
  const retry = useCallback((rowId: LocalSetupRowId) => dispatch({ type: "retry", rowId }), []);

  const handOff = useCallback((): LocalSetupHandOff => {
    const current = stateRef.current;
    // A row's state is its model's.
    const modelOf = (rowId: OptionalRowId): LocalSetupItemState | undefined =>
      current.rows.find((row) => row.rowId === rowId)?.items[0];
    const ready = { cleanup: false, assistant: false };
    const pending: OptionalRowId[] = [];
    for (const rowId of ["cleanup", "assistant"] as const) {
      const status = modelOf(rowId)?.status;
      if (status === "done") ready[rowId] = true;
      else if (status && isQueued(status)) pending.push(rowId);
    }

    const continueInBackground = (onModelReady: (item: LocalSetupDownload) => void): void => {
      cancelledRef.current = true;
      handedOffRef.current = true;
      const running = runningRef.current;
      runningRef.current = null;
      const steps: Array<{ item: LocalSetupDownload; result?: Promise<boolean> }> = [];
      if (running) {
        // The tray shows it from here on.
        handOverLocalSetupDownload(running.item);
        steps.push({ item: running.item, result: running.result });
      }
      // What hasn't started yet, in queue order. A failed row stays as it is.
      for (const row of current.rows) {
        if (failedItem(current, row.rowId)) continue;
        for (const item of row.items) {
          if (item.status === "waiting") {
            steps.push({ item: { kind: item.kind, id: item.id, bytes: item.bytes } });
          }
        }
      }
      void runLocalSetupHandOff(() => finishInBackground(steps, onModelReady));
    };

    return { ready, pending, continueInBackground };
  }, []);

  return {
    rows,
    started: state.started,
    allDone: allEnabledDone(state),
    onDisk: state.onDisk,
    inventoryLoaded,
    start,
    retry,
    handOff,
  };
}
