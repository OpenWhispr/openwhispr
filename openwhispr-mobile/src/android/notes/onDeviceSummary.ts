import { useEffect, useState } from 'react';
import { create } from 'zustand';
import {
  ANDROID_MODELS,
  androidModelDownload,
  downloadAndroidModel,
  modelReady,
  useModelDownloads,
  type AndroidModelId,
} from '../models';
import { useConfigStore } from '@/android/store/useConfigStore';
import { dlog } from '@/android/lib/debugLog';

/**
 * Figma R6: Note formatting On device, and the phone has no text model yet. A meeting's Summary
 * card offers the model; Download model gets it, then writes the title and summary on the phone.
 * The job lives here, outside the note screen, so leaving the note doesn't stop it.
 */
export type OnDeviceSummaryStage = 'downloading' | 'writing' | 'failed';

export const useOnDeviceSummaryJobs = create<{ jobs: Record<number, OnDeviceSummaryStage> }>(
  () => ({ jobs: {} }),
);

function setStage(noteId: number, stage: OnDeviceSummaryStage | undefined) {
  useOnDeviceSummaryJobs.setState((state) => {
    const jobs = { ...state.jobs };
    if (stage) jobs[noteId] = stage;
    else delete jobs[noteId];
    return { jobs };
  });
}

/** The text model Note formatting On device runs on (the one picked in Models, else the default). */
export function phoneTextModel(): AndroidModelId {
  const { selectedTextModel } =
    require('@/android/LocalTextModel') as typeof import('@/android/LocalTextModel');
  return selectedTextModel();
}

/**
 * Downloads the text model (or waits on a download already running), then writes the meeting's
 * title and summary on the phone. A failed download leaves the card on Try again.
 */
export async function startOnDeviceSummary(
  noteId: number,
  writeOnPhone: (noteId: number) => Promise<void>,
): Promise<void> {
  const stage = useOnDeviceSummaryJobs.getState().jobs[noteId];
  if (stage === 'downloading' || stage === 'writing') return;
  const model = phoneTextModel();
  setStage(noteId, 'downloading');
  dlog.info('notes', 'ondevice_summary.download', { model });
  try {
    await (androidModelDownload(model) ?? downloadAndroidModel(model));
    if (!(await modelReady(model))) throw new Error('text model not ready');
  } catch (error) {
    dlog.failure('notes', 'ondevice_summary.download', error, { model });
    setStage(noteId, 'failed');
    return;
  }
  setStage(noteId, 'writing');
  try {
    await writeOnPhone(noteId);
  } catch (error) {
    // The model is on the phone now: the card gives way to Write summary, which runs here.
    dlog.failure('notes', 'ondevice_summary.write', error, { model });
  } finally {
    setStage(noteId, undefined);
  }
}

/**
 * Whether this note's Summary card should offer the text model: Note formatting is On device and
 * the model it runs on isn't on the phone. Read again whenever a download starts or ends.
 */
export function useNeedsPhoneTextModel(active: boolean): boolean {
  const notesMode = useConfigStore((state) => state.config?.inference?.notes?.mode);
  const picked = useConfigStore((state) => state.config?.androidTextModel);
  const downloading = useModelDownloads((state) => Object.keys(state.progress).length);
  const [needs, setNeeds] = useState(false);
  useEffect(() => {
    if (!active || notesMode !== 'local') {
      setNeeds(false);
      return;
    }
    let current = true;
    modelReady(phoneTextModel())
      .then((ready) => current && setNeeds(!ready))
      .catch(() => current && setNeeds(false));
    return () => {
      current = false;
    };
  }, [active, notesMode, picked, downloading]);
  return needs;
}

export function phoneTextModelSize(model: AndroidModelId): { name: string; bytes: number } {
  return { name: ANDROID_MODELS[model].title, bytes: ANDROID_MODELS[model].bytes };
}
