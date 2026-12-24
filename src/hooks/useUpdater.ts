import { useState, useEffect, useCallback } from "react";
import type { ReleaseNotes, UpdateStatusResult } from "../types/electron";

interface UpdateInfo {
  version?: string;
  releaseDate?: string;
  releaseNotes?: ReleaseNotes;
  files?: any[];
}

interface UpdateState {
  status: UpdateStatusResult;
  info: UpdateInfo | null;
  downloadProgress: number;
  isChecking: boolean;
  isDownloading: boolean;
  isInstalling: boolean;
  installStalled: boolean;
}

let globalState: UpdateState = {
  status: {
    updateAvailable: false,
    updateDownloaded: false,
    isDevelopment: false,
    isSupported: true,
    policyReady: false,
  },
  info: null,
  downloadProgress: 0,
  isChecking: false,
  isDownloading: false,
  isInstalling: false,
  installStalled: false,
};
let installTimeout: ReturnType<typeof setTimeout> | null = null;
const statusVersions = { snapshot: 0, available: 0, downloaded: 0, blocked: 0 };

const stateListeners = new Set<(state: UpdateState) => void>();
let listenersRegistered = false;
const cleanupFunctions: Array<() => void> = [];

function notifyListeners() {
  stateListeners.forEach((listener) => listener({ ...globalState }));
}

function updateGlobalState(updates: Partial<UpdateState>) {
  if (updates.isInstalling === false && installTimeout !== null) {
    clearTimeout(installTimeout);
    installTimeout = null;
  }
  globalState = { ...globalState, ...updates };
  notifyListeners();
}

// Main ends running work only once no verdict allows it, not while one is pending.
const isBlocked = (status: UpdateStatusResult) =>
  status.updateMode == null || status.updateMode === "it_managed";

const BLOCKED_UPDATE_STATE: Partial<UpdateState> = {
  info: null,
  isChecking: false,
  isDownloading: false,
  isInstalling: false,
  installStalled: false,
  downloadProgress: 0,
};

// Other status events (a toggled setting, a policy refresh) leave the info as it was.
const isInfoCurrent = (versionsAtRead: typeof statusVersions) =>
  statusVersions.available === versionsAtRead.available &&
  statusVersions.downloaded === versionsAtRead.downloaded &&
  statusVersions.blocked === versionsAtRead.blocked;

function registerEventListeners() {
  if (listenersRegistered || !window.electronAPI) {
    return;
  }

  listenersRegistered = true;

  if (window.electronAPI.onUpdateStatusChanged) {
    const dispose = window.electronAPI.onUpdateStatusChanged((status) => {
      statusVersions.snapshot++;
      const wasBlocked = isBlocked(globalState.status);
      const blocked = isBlocked(status);
      if (blocked) statusVersions.blocked++;
      updateGlobalState({
        status,
        ...(blocked ? BLOCKED_UPDATE_STATE : {}),
      });
      if (wasBlocked && !blocked) {
        const versionsAtRead = { ...statusVersions };
        window.electronAPI
          .getUpdateInfo?.()
          .then((info) => {
            if (info && !isBlocked(globalState.status) && isInfoCurrent(versionsAtRead)) {
              updateGlobalState({ info });
            }
          })
          .catch(() => {});
      }
    });
    if (dispose) cleanupFunctions.push(dispose);
  }

  if (window.electronAPI.onUpdateAvailable) {
    const dispose = window.electronAPI.onUpdateAvailable((_event, info) => {
      statusVersions.available++;
      updateGlobalState({
        status: { ...globalState.status, updateAvailable: true },
        info: info || globalState.info,
      });
    });
    if (dispose) cleanupFunctions.push(dispose);
  }

  if (window.electronAPI.onUpdateNotAvailable) {
    const dispose = window.electronAPI.onUpdateNotAvailable(() => {
      statusVersions.available++;
      // Preserve downloaded state — don't nuke a pending install
      const keepDownloaded = globalState.status.updateDownloaded;
      updateGlobalState({
        status: {
          ...globalState.status,
          updateAvailable: false,
          updateDownloaded: keepDownloaded,
        },
        info: keepDownloaded ? globalState.info : null,
        isChecking: false,
      });
    });
    if (dispose) cleanupFunctions.push(dispose);
  }

  if (window.electronAPI.onUpdateDownloaded) {
    const dispose = window.electronAPI.onUpdateDownloaded((_event, info) => {
      statusVersions.downloaded++;
      updateGlobalState({
        status: { ...globalState.status, updateDownloaded: true },
        info: info || globalState.info,
        downloadProgress: 100,
        isDownloading: false,
        isInstalling: false,
        installStalled: false,
      });
    });
    if (dispose) cleanupFunctions.push(dispose);
  }

  if (window.electronAPI.onUpdateDownloadProgress) {
    const dispose = window.electronAPI.onUpdateDownloadProgress((_event, progressObj) => {
      updateGlobalState({
        downloadProgress: progressObj?.percent || 0,
        isDownloading: true,
      });
    });
    if (dispose) cleanupFunctions.push(dispose);
  }

  if (window.electronAPI.onUpdateError) {
    const dispose = window.electronAPI.onUpdateError(() => {
      updateGlobalState({
        isChecking: false,
        isDownloading: false,
        isInstalling: false,
        installStalled: false,
      });
    });
    if (dispose) cleanupFunctions.push(dispose);
  }
}

function cleanup() {
  if (stateListeners.size === 0 && listenersRegistered) {
    cleanupFunctions.forEach((fn) => fn());
    cleanupFunctions.length = 0;
    listenersRegistered = false;
  }
}

function consumeInstallStall(): boolean {
  if (!globalState.installStalled) return false;
  updateGlobalState({ installStalled: false });
  return true;
}

export function useUpdater() {
  const [state, setState] = useState<UpdateState>(globalState);

  useEffect(() => {
    stateListeners.add(setState);
    registerEventListeners();
    let active = true;
    const initialInfo = globalState.info;

    const initializeUpdateStatus = async () => {
      try {
        const versionsAtRead = { ...statusVersions };
        if (window.electronAPI?.getUpdateStatus) {
          const status = await window.electronAPI.getUpdateStatus();
          if (!active) return;
          if (statusVersions.snapshot === versionsAtRead.snapshot) {
            // Availability and download events each supersede only their own field.
            statusVersions.snapshot++;
            const merged = { ...status };
            if (statusVersions.available !== versionsAtRead.available) {
              merged.updateAvailable = globalState.status.updateAvailable;
            }
            if (statusVersions.downloaded !== versionsAtRead.downloaded) {
              merged.updateDownloaded = globalState.status.updateDownloaded;
            }
            const blocked = isBlocked(merged);
            if (blocked) statusVersions.blocked++;
            updateGlobalState({
              status: merged,
              ...(blocked ? BLOCKED_UPDATE_STATE : {}),
            });
          }
        }

        if (window.electronAPI?.getUpdateInfo) {
          const info = await window.electronAPI.getUpdateInfo();
          if (
            active &&
            info &&
            globalState.info === initialInfo &&
            !isBlocked(globalState.status) &&
            isInfoCurrent(versionsAtRead)
          ) {
            updateGlobalState({ info });
          }
        }
      } catch (error) {
        if (active) console.error("Failed to initialize update status:", error);
      }
    };

    void initializeUpdateStatus();

    return () => {
      active = false;
      stateListeners.delete(setState);
      cleanup();
    };
  }, []);

  const checkForUpdates = useCallback(async () => {
    updateGlobalState({ isChecking: true });
    try {
      return await window.electronAPI.checkForUpdates();
    } finally {
      updateGlobalState({ isChecking: false });
    }
  }, []);

  const downloadUpdate = useCallback(async () => {
    if (state.status.updateDownloaded) {
      return { success: true, message: "Update already downloaded" };
    }

    updateGlobalState({ isDownloading: true, downloadProgress: 0 });
    try {
      const result = await window.electronAPI.downloadUpdate();
      if (!result.success && result.code) {
        throw Object.assign(new Error(result.message), { code: result.code });
      }
      return result;
    } catch (error) {
      updateGlobalState({ isDownloading: false });
      throw error;
    }
  }, [state.status.updateDownloaded]);

  const installUpdate = useCallback(async () => {
    if (!state.status.updateDownloaded) {
      throw new Error("No update available to install");
    }

    if (globalState.isInstalling) return;
    updateGlobalState({ isInstalling: true, installStalled: false });
    try {
      const result = await window.electronAPI.installUpdate();
      if (result.cancelled) {
        updateGlobalState({ isInstalling: false });
        return;
      }
      if (!result.success) {
        throw Object.assign(new Error(result.message || "Failed to install update"), {
          ...(result.code ? { code: result.code } : {}),
        });
      }
      // A policy block meanwhile ended this install.
      if (!globalState.isInstalling) return;
      // Timed only now: main first saves the app's work, and may wait for the user's answer.
      // One deadline serves every updater consumer, independent of locale/UI lifetime.
      installTimeout = setTimeout(() => {
        updateGlobalState({ isInstalling: false, installStalled: true });
      }, 10000);
    } catch (error) {
      updateGlobalState({ isInstalling: false });
      throw error;
    }
  }, [state.status.updateDownloaded]);

  const getAppVersion = useCallback(async () => {
    try {
      const result = await window.electronAPI.getAppVersion();
      return result.version;
    } catch (error) {
      console.error("Failed to get app version:", error);
      return null;
    }
  }, []);

  return {
    status: state.status,
    info: state.info,
    downloadProgress: state.downloadProgress,
    isChecking: state.isChecking,
    isDownloading: state.isDownloading,
    isInstalling: state.isInstalling,
    installStalled: state.installStalled,
    consumeInstallStall,
    checkForUpdates,
    downloadUpdate,
    installUpdate,
    getAppVersion,
  };
}
