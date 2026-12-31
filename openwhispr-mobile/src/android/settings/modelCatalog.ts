import { useCallback, useEffect, useState } from 'react';
import { useIsFocused } from '@react-navigation/native';
import {
  ANDROID_MODELS,
  modelReady,
  modelSupported,
  recommendedCleanupModel,
  useModelDownloads,
  type AndroidModelId,
} from '../models';
import { canTranscribeMeetings } from '../speechSelection';
import type { SettingsKey } from './strings';

export type ModelKind = 'speech' | 'cleanup' | 'text' | 'diarization';

export interface CatalogModelRow {
  id: AndroidModelId;
  kind: ModelKind;
  name: string;
  line?: SettingsKey;
  recommended?: boolean;
}

/** The Settings names and lines for each on-device model, best first in each kind. */
export const MODEL_ROWS: CatalogModelRow[] = [
  {
    id: 'openwhispr-ribbon-1',
    kind: 'speech',
    name: 'Ribbon 1',
    line: 'languages25',
    recommended: true,
  },
  {
    id: 'parakeet-v3',
    kind: 'speech',
    name: 'Parakeet v3',
    line: 'languages25',
  },
  { id: 'moonshine-small', kind: 'speech', name: 'Moonshine Small', line: 'englishOnly' },
  { id: 'moonshine-tiny', kind: 'speech', name: 'Moonshine Tiny', line: 'englishOnlyFastest' },
  { id: 'tinyasr', kind: 'speech', name: 'TinyASR', line: 'languages6' },
  // Cleanup lists OpenWhispr Text Edit first (0.8B default at the top, 2B, 4B on 12 GB+), followed
  // by the general Qwen models in `catalogRowsForKind('cleanup')`. Each physical model lives once
  // in `MODEL_ROWS` so readiness hashing and unified views never duplicate Qwen.
  {
    id: 'openwhispr-text-edit-0.8b-v1-q8_0',
    kind: 'cleanup',
    name: 'OpenWhispr Text Edit 0.8B',
    line: 'fastestAnyPhone',
  },
  {
    id: 'openwhispr-text-edit-2b-v1-q4_k_m',
    kind: 'cleanup',
    name: 'OpenWhispr Text Edit 2B',
    line: 'greatQualityNeeds8gb',
  },
  {
    id: 'openwhispr-text-edit-4b-v1-q4_k_m',
    kind: 'cleanup',
    name: 'OpenWhispr Text Edit 4B',
    line: 'greatQualityNeeds12gb',
  },
  // Assistant and Note formatting keep the general Qwen instruction models.
  {
    id: 'qwen35-2b',
    kind: 'text',
    name: 'Qwen3.5 2B',
    line: 'greatQualityNeeds6gb',
    recommended: true,
  },
  { id: 'qwen-balanced', kind: 'text', name: 'Qwen3 1.7B', line: 'goodQualityNeeds8gb' },
  { id: 'qwen-small', kind: 'text', name: 'Qwen 0.5B', line: 'fastestAnyPhone' },
  {
    id: 'meeting-speakers',
    kind: 'diarization',
    name: 'Meeting speakers',
    line: 'meetingSpeakersBody',
  },
];

/**
 * Visible catalog rows for a kind. `cleanup` shows OpenWhispr Text Edit models first followed by
 * the general Qwen models, with `recommended` set on the single RAM-matched Text Edit model only.
 * `text` (Assistant / Note formatting) shows only the general Qwen models.
 */
export function catalogRowsForKind(kind: ModelKind): CatalogModelRow[] {
  if (kind === 'cleanup') {
    const recommended = recommendedCleanupModel();
    return MODEL_ROWS.filter(
      (row) => (row.kind === 'cleanup' || row.kind === 'text') && modelSupported(row.id),
    ).map((row) => ({ ...row, recommended: row.id === recommended }));
  }
  return MODEL_ROWS.filter((row) => row.kind === kind && modelSupported(row.id));
}

/** The speech models a meeting on the phone can be recorded with, in catalog order. */
export const meetingModelRows = () =>
  MODEL_ROWS.filter(
    (row) => row.kind === 'speech' && canTranscribeMeetings(row.id) && modelSupported(row.id),
  );

export const modelName = (id: AndroidModelId) =>
  MODEL_ROWS.find((row) => row.id === id)?.name ?? ANDROID_MODELS[id]?.title ?? id;

/** "670 MB" or "1.1 GB". */
export function formatSize(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

/**
 * Which models are on this phone, re-read whenever a download ends or the screen comes back.
 * `checked` stays false until the first read (it hashes every file, a few seconds on a cold start).
 */
export function useModelsReady() {
  const [ready, setReady] = useState<Partial<Record<AndroidModelId, boolean>>>({});
  const [checked, setChecked] = useState(false);
  const progress = useModelDownloads((state) => state.progress);
  const activeDownloads = Object.keys(progress).sort().join(',');
  const focused = useIsFocused();
  const refresh = useCallback(async () => {
    const rows = await Promise.all(
      MODEL_ROWS.map(async ({ id }) => [id, await modelReady(id).catch(() => false)] as const),
    );
    setReady(Object.fromEntries(rows));
    setChecked(true);
  }, []);
  useEffect(() => {
    if (focused) refresh().catch(() => undefined);
  }, [activeDownloads, focused, refresh]);
  return { ready, checked, progress, refresh };
}
