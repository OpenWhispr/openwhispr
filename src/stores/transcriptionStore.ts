import { create } from "zustand";
import type { TranscriptionItem } from "../types/electron";

interface TranscriptionState {
  transcriptions: TranscriptionItem[];
  includeDiscarded: boolean;
}

const useTranscriptionStore = create<TranscriptionState>()(() => ({
  transcriptions: [],
  includeDiscarded: false,
}));

let hasBoundIpcListeners = false;
const DEFAULT_LIMIT = 50;
let currentLimit = DEFAULT_LIMIT;
let loadGeneration = 0;

function ensureIpcListeners() {
  if (hasBoundIpcListeners || typeof window === "undefined") {
    return;
  }

  const disposers: Array<() => void> = [];

  if (window.electronAPI?.onTranscriptionAdded) {
    const dispose = window.electronAPI.onTranscriptionAdded((item) => {
      if (item) {
        addTranscription(item);
      }
    });
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }

  if (window.electronAPI?.onTranscriptionDeleted) {
    const dispose = window.electronAPI.onTranscriptionDeleted(({ id }) => {
      removeTranscription(id);
    });
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }

  if (window.electronAPI?.onTranscriptionUpdated) {
    const dispose = window.electronAPI.onTranscriptionUpdated((item) => {
      if (item) {
        updateTranscription(item);
      }
    });
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }

  if (window.electronAPI?.onTranscriptionsCleared) {
    const dispose = window.electronAPI.onTranscriptionsCleared(() => {
      clearTranscriptions();
    });
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }

  if (window.electronAPI?.onTranscriptionsChanged) {
    const dispose = window.electronAPI.onTranscriptionsChanged(() => {
      void initializeTranscriptions().catch((error) => {
        console.error("Failed to reload transcription history after import:", error);
      });
    });
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }

  if (window.electronAPI?.onDatabaseAccountScopeChanged) {
    // History holds whose rows main's database has in view: a token rotation
    // keeps them, and so does signing out of a device only one account has used.
    let visibleAccountId: string | null | undefined;
    let broadcastReceived = false;
    void window.electronAPI
      .getDatabaseAccountScope?.()
      .then((scope) => {
        if (!broadcastReceived) visibleAccountId = scope.visibleAccountId;
      })
      .catch((error) => {
        console.error("Failed to read the history's account scope:", error);
      });
    const dispose = window.electronAPI.onDatabaseAccountScopeChanged((scope) => {
      broadcastReceived = true;
      if (scope.visibleAccountId === visibleAccountId) return;
      visibleAccountId = scope.visibleAccountId;
      clearTranscriptions();
      void initializeTranscriptions().catch((error) => {
        console.error("Failed to reload transcription history after an account change:", error);
      });
    });
    disposers.push(dispose);
  }

  hasBoundIpcListeners = true;

  window.addEventListener("beforeunload", () => {
    disposers.forEach((dispose) => dispose());
  });
}

export async function initializeTranscriptions(
  limit = currentLimit,
  includeDiscarded = useTranscriptionStore.getState().includeDiscarded
) {
  currentLimit = limit;
  ensureIpcListeners();
  const gen = ++loadGeneration;
  const items = await window.electronAPI.getTranscriptions(limit, { includeDiscarded });
  if (gen !== loadGeneration) return items;
  useTranscriptionStore.setState({ transcriptions: items, includeDiscarded });
  return items;
}

export function addTranscription(item: TranscriptionItem) {
  if (!item) return;
  if (item.status === "discarded" && !useTranscriptionStore.getState().includeDiscarded) return;
  const { transcriptions } = useTranscriptionStore.getState();
  const withoutDuplicate = transcriptions.filter((existing) => existing.id !== item.id);
  useTranscriptionStore.setState({
    transcriptions: [item, ...withoutDuplicate].slice(0, currentLimit),
  });
}

export function removeTranscription(id: number) {
  if (id == null) return;
  const { transcriptions } = useTranscriptionStore.getState();
  const next = transcriptions.filter((item) => item.id !== id);
  if (next.length === transcriptions.length) return;
  useTranscriptionStore.setState({ transcriptions: next });
}

export function updateTranscription(item: TranscriptionItem) {
  if (!item) return;
  const { transcriptions } = useTranscriptionStore.getState();
  const next = transcriptions.map((existing) => (existing.id === item.id ? item : existing));
  useTranscriptionStore.setState({ transcriptions: next });
}

export function clearTranscriptions() {
  if (useTranscriptionStore.getState().transcriptions.length === 0) return;
  useTranscriptionStore.setState({ transcriptions: [] });
}

export function useTranscriptions() {
  return useTranscriptionStore((state) => state.transcriptions);
}

export function useShowDiscarded() {
  return useTranscriptionStore((state) => state.includeDiscarded);
}
