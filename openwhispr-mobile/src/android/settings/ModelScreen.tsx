import { ActivityIndicator, Alert } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { create } from 'zustand';
import { useConfigStore } from '@/android/store/useConfigStore';
import { useHome } from '../home/kit';
import { selectedCleanupModel, selectedTextModelFor } from '../cleanupSelection';
import { modelBytes, removeAndroidModel, type AndroidModelId } from '../models';
import { DEFAULT_SPEECH_MODEL, type AndroidSpeechModelId } from '../speechSelection';
import { Group, SettingsPage, showToast, useReduceMotion } from './kit';
import { ModelListRow, type ModelState } from './ModelListRow';
import { startModelDownload } from './ModelRow';
import {
  catalogRowsForKind,
  formatSize,
  meetingModelRows,
  modelName,
  useModelsReady,
  type ModelKind,
} from './modelCatalog';
import { settingsT, useSettingsT, type SettingsKey } from './strings';
import type { AndroidCleanupModelId, AndroidTextModelId, UserConfig } from '@/android/types';

/** `meeting`: the speech models that can transcribe meetings, apart from dictation's choice. */
type ScreenKind = ModelKind | 'meeting';
const TITLE: Record<ScreenKind, SettingsKey> = {
  speech: 'speechModel',
  cleanup: 'textModel',
  text: 'assistant',
  diarization: 'meetingSpeakers',
  meeting: 'meetingRecording',
};
const NOTHING: Record<ScreenKind, SettingsKey> = {
  speech: 'nothingSpeech',
  cleanup: 'nothingText',
  text: 'nothingText',
  diarization: 'nothingMeeting',
  meeting: 'nothingMeetingRecording',
};

/** Models removed from the list whose files wait for the Undo snackbar to close. */
export const useRemovals = create<{ pending: AndroidModelId[] }>(() => ({ pending: [] }));
export const setPending = (id: AndroidModelId, pending: boolean) =>
  useRemovals.setState((state) => ({
    pending: pending ? [...state.pending, id] : state.pending.filter((item) => item !== id),
  }));

/** The row goes back to "not downloaded" at once; the files go only when the snackbar closes. */
export function removeWithUndo(id: AndroidModelId, refresh: () => Promise<void>) {
  setPending(id, true);
  showToast(settingsT('removedModel', { model: modelName(id) }), 'neutral', {
    label: settingsT('undo'),
    onPress: () => setPending(id, false),
    onClose: () => {
      removeAndroidModel(id)
        .catch((error: Error) => showToast(error.message, 'error'))
        .then(refresh)
        .finally(() => setPending(id, false));
    },
  });
}

/**
 * Settings → Processing → Speech, Text cleanup or Meeting speakers (8.3 v2): one list in a fixed
 * order, each row showing whether it is on the phone, downloading, ready or in use, with a bin.
 */
export default function ModelScreen() {
  const t = useSettingsT();
  const reduceMotion = useReduceMotion();
  const { c } = useHome();
  const params = useLocalSearchParams<{ kind?: string }>();
  const kind: ScreenKind =
    params.kind === 'cleanup' ||
    params.kind === 'text' ||
    params.kind === 'diarization' ||
    params.kind === 'meeting'
      ? params.kind
      : 'speech';
  const config = useConfigStore((s) => s.config);
  const pending = useRemovals((s) => s.pending);
  const { ready, checked, progress, refresh } = useModelsReady();
  const rows = kind === 'meeting' ? meetingModelRows() : catalogRowsForKind(kind);
  const onPhone = (id: AndroidModelId) => Boolean(ready[id]) && !pending.includes(id);
  // Meeting speakers has one model, used whenever it is on the phone. Meetings use the first
  // meeting model on the phone, so nothing is chosen there.
  const chosen: AndroidModelId =
    kind === 'speech'
      ? (config?.androidSpeechModel ?? DEFAULT_SPEECH_MODEL)
      : kind === 'cleanup'
        ? selectedCleanupModel(config)
        : kind === 'text'
          ? selectedTextModelFor(config)
          : kind === 'meeting'
            ? (rows.find((row) => ready[row.id])?.id ?? rows[0].id)
            : rows[0].id;
  const downloadingId = Object.keys(progress)[0];

  const use = (id: AndroidModelId) => {
    if (kind === 'diarization' || kind === 'meeting') return;
    const change: Partial<UserConfig> =
      kind === 'speech'
        ? { androidSpeechModel: id as AndroidSpeechModelId }
        : kind === 'cleanup'
          ? { androidCleanupModel: id as AndroidCleanupModelId }
          : { androidTextModel: id as AndroidTextModelId };
    void useConfigStore.getState().updateConfig(change);
  };

  const remove = (id: AndroidModelId) => {
    // A meeting model that is also the dictation model warns as the speech list does; a shared
    // Qwen model warns when selected by either Text cleanup or Assistant/Note formatting.
    const inUse =
      kind === 'meeting'
        ? id === (config?.androidSpeechModel ?? DEFAULT_SPEECH_MODEL)
        : kind === 'cleanup' || kind === 'text'
          ? id === selectedCleanupModel(config) || id === selectedTextModelFor(config)
          : id === chosen;
    if (!inUse || kind === 'diarization') {
      removeWithUndo(id, refresh);
      return;
    }
    // 8.6: removing the model in use stops on-device processing until another is chosen.
    Alert.alert(
      t('removeTitle', { model: modelName(id) }),
      t('removeInUseBody', {
        kind: t(kind === 'text' || kind === 'cleanup' ? 'textKind' : 'speechKind'),
      }),
      [
        { text: t('cancel'), style: 'cancel' },
        { text: t('remove'), style: 'destructive', onPress: () => removeWithUndo(id, refresh) },
      ],
    );
  };

  const state = (id: AndroidModelId): ModelState =>
    progress[id] !== undefined
      ? 'downloading'
      : !onPhone(id)
        ? 'absent'
        : id === chosen
          ? 'inUse'
          : 'ready';

  const downloaded = rows.filter((row) => onPhone(row.id));
  const bytes = downloaded.reduce((sum, row) => sum + modelBytes(row.id), 0);

  return (
    <SettingsPage title={t(TITLE[kind])}>
      {!checked ? (
        <ActivityIndicator color={c.accent} style={{ marginTop: 24 }} />
      ) : (
        <Group
          inset={56}
          footer={
            downloaded.length
              ? t('modelsOnPhone', { count: downloaded.length, size: formatSize(bytes) })
              : t(NOTHING[kind])
          }
        >
          {rows.map((row) => (
            <ModelListRow
              key={row.id}
              row={row}
              state={state(row.id)}
              progress={progress[row.id]}
              dimmed={downloadingId !== undefined && downloadingId !== row.id}
              reduceMotion={reduceMotion}
              onDownload={() =>
                pending.includes(row.id) ? setPending(row.id, false) : startModelDownload(row.id)
              }
              onUse={() => use(row.id)}
              onRemove={() => remove(row.id)}
              onSettled={(ok) => {
                void refresh();
                // A finished download is only chosen when nothing usable was chosen yet.
                if (ok && kind !== 'meeting' && !onPhone(chosen)) use(row.id);
              }}
            />
          ))}
        </Group>
      )}
    </SettingsPage>
  );
}
