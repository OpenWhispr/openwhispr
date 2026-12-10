import React, { useEffect, useRef, useState, useCallback } from 'react';
import { View, ScrollView, Pressable, ActivityIndicator, Alert, Platform } from 'react-native';
import { Text } from '@/components/ui/Text';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { LocalWhisperService } from '@/services/transcription/LocalWhisperService';
import { LocalParakeetService } from '@/services/transcription/LocalParakeetService';
import { LocalCohereService } from '@/services/transcription/LocalCohereService';
import { LocalTranscriptionService } from '@/services/transcription/LocalTranscriptionService';
import {
  getDeviceTotalMemoryBytes,
  LocalCleanupModelService,
} from '@/services/reasoning/LocalCleanupModelService';
import { getPreferredTranscriptionLanguages } from '@/lib/transcriptionLanguage';
import {
  getLocalModelCatalog,
  LOCAL_MODEL_TITLES,
  type LocalModelCatalogEntry,
} from '@/lib/localModelCatalog';
import {
  getLocalCleanupCatalog,
  isLocalCleanupModelKey,
  LOCAL_CLEANUP_MODEL_KEYS,
  LOCAL_CLEANUP_MODEL_TITLES,
  type LocalCleanupCatalogEntry,
} from '@/lib/localCleanupCatalog';
import { parakeetVersionForLocalModelKey } from '@/services/transcription/localEngine';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { readableColumn } from '@/components/ui/readableColumn';
import {
  RIBBON_1_ZIP_BYTES,
  useModelDownloadStore,
  isActiveDownload,
  type DownloadableModelKey,
  type LocalModelKey,
} from '@/store/useModelDownloadStore';
import { confirmDestructive } from '@/lib/alerts';
import { safeHaptics } from '@/lib/utils';
import { ModelLanguagesButton } from '@/components/settings/ModelLanguagesButton';
import type { ModelDownloadKind } from '@/lib/modelDownloadLink';

const GIB = 1024 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function partialDownloadMessage(key: DownloadableModelKey, staged: number): string {
  const reused =
    key === 'parakeet-v2' ||
    key === 'parakeet-v3' ||
    key === 'cohere-transcribe-2.0-nano' ||
    (key === 'openwhispr-ribbon-1' && staged >= RIBBON_1_ZIP_BYTES);
  return reused
    ? `${formatBytes(staged)} saved from an earlier attempt will be reused.`
    : `${formatBytes(staged)} left from an interrupted download.`;
}

const SCREEN_TITLES: Record<ModelDownloadKind, string> = {
  speech: 'Speech Models',
  cleanup: 'Text Cleanup Models',
};

const INTROS: Record<ModelDownloadKind | 'all', string> = {
  all: 'Download models for fast offline dictation and cleanup. Recommended models match your dictation language and device memory.',
  speech:
    'Download a speech model for fast offline dictation. Recommended models match your dictation language.',
  cleanup:
    'Download a model for fast offline text cleanup. Recommended models match your device memory.',
};

const SPEECH_HELP =
  Platform.OS === 'ios'
    ? 'One speech model is enough — Local Mode picks the right engine from your dictation language. OpenWhispr Ribbon 1 is the fastest and most accurate CoreML model for English and 24 European languages. Cohere Transcribe 2 Nano covers Chinese, Japanese, Korean, Arabic, Vietnamese, and 9 European languages. Whisper base covers everything else.'
    : 'Whisper base runs offline speech recognition across ~99 languages.';
const CLEANUP_HELP =
  'One OpenWhispr Text Edit model is enough. The recommended one suits this device’s memory; 0.8B is the fastest and 4B the most accurate.';
const HELP: Record<ModelDownloadKind | 'all', string> = {
  all: `${SPEECH_HELP} Download an OpenWhispr Text Edit model for higher-accuracy on-device cleanup.`,
  speech: SPEECH_HELP,
  cleanup: CLEANUP_HELP,
};

function parseKind(value: string | undefined): ModelDownloadKind | undefined {
  return value === 'speech' || value === 'cleanup' ? value : undefined;
}

function modelTitle(key: DownloadableModelKey): string {
  return isLocalCleanupModelKey(key) ? LOCAL_CLEANUP_MODEL_TITLES[key] : LOCAL_MODEL_TITLES[key];
}

interface RenderableModelRow {
  key: DownloadableModelKey;
  title: string;
  description: string;
  metaNote: string;
  sizeBytes: number;
  recommended: boolean;
  downloaded: boolean;
  speechModelKey?: LocalModelKey;
  minMemoryGb?: number;
}

function speechRow(model: LocalModelCatalogEntry): RenderableModelRow {
  return {
    key: model.key,
    title: model.title,
    description: model.description,
    metaNote: model.languagesNote,
    sizeBytes: model.sizeBytes,
    recommended: model.recommended,
    downloaded: model.downloaded,
    speechModelKey: model.key,
  };
}

function cleanupRow(model: LocalCleanupCatalogEntry): RenderableModelRow {
  return {
    key: model.key,
    title: model.title,
    description: model.description,
    metaNote: `On-device cleanup · ${model.minMemoryGb} GB+ RAM`,
    sizeBytes: model.sizeBytes,
    recommended: model.recommended,
    downloaded: model.downloaded,
    minMemoryGb: model.minMemoryGb,
  };
}

export default function ModelDownloadScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ kind?: string; download?: string }>();
  const kind = parseKind(params.kind);
  const showSpeech = kind !== 'cleanup';
  const showCleanup = kind !== 'speech';
  const [speechCatalog, setSpeechCatalog] = useState<LocalModelCatalogEntry[]>([]);
  const [cleanupCatalog, setCleanupCatalog] = useState<LocalCleanupCatalogEntry[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isAvailable, setIsAvailable] = useState(false);
  const [deviceMemoryBytes, setDeviceMemoryBytes] = useState<number | null>(null);
  // Bytes a failed or interrupted download left staged, per key (absent = none).
  const [stagedBytes, setStagedBytes] = useState<Partial<Record<DownloadableModelKey, number>>>({});
  const hasLoadedRef = useRef(false);
  const downloads = useModelDownloadStore((state) => state.downloads);
  const completedCount = useModelDownloadStore((state) => state.completedCount);
  const startDownload = useModelDownloadStore((state) => state.startDownload);
  const cancelDownload = useModelDownloadStore((state) => state.cancelDownload);
  const activeKey = (Object.keys(downloads) as DownloadableModelKey[]).find((key) =>
    isActiveDownload(downloads[key]),
  );
  const anyBusy = activeKey !== undefined;
  // Downloads run one at a time, so a filtered screen says when the one blocking it isn't listed.
  const busyElsewhere =
    kind !== undefined &&
    activeKey !== undefined &&
    isLocalCleanupModelKey(activeKey) !== (kind === 'cleanup');
  const autoStartedRef = useRef(false);

  const loadCatalog = useCallback(async () => {
    try {
      if (!hasLoadedRef.current) {
        setIsLoading(true);
      }
      const speechAvailable = LocalTranscriptionService.isAvailable();
      const cleanupAvailable = LocalCleanupModelService.isAvailable();
      setIsAvailable(speechAvailable || cleanupAvailable);

      const [speechAvailability, cleanupDownloaded, totalMemoryBytes] = await Promise.all([
        speechAvailable ? LocalTranscriptionService.getAvailability() : Promise.resolve(null),
        cleanupAvailable
          ? LocalCleanupModelService.getDownloadedMap()
          : Promise.resolve({
              'openwhispr-text-edit-0.8b-v1-q8_0': false,
              'openwhispr-text-edit-2b-v1-q4_k_m': false,
              'openwhispr-text-edit-4b-v1-q4_k_m': false,
            }),
        cleanupAvailable ? getDeviceTotalMemoryBytes() : Promise.resolve(null),
      ]);

      setDeviceMemoryBytes(totalMemoryBytes);

      if (speechAvailability) {
        setSpeechCatalog(
          getLocalModelCatalog(getPreferredTranscriptionLanguages(), speechAvailability),
        );
      } else {
        setSpeechCatalog([]);
      }

      setCleanupCatalog(
        getLocalCleanupCatalog({
          llamaSupported: cleanupAvailable,
          downloaded: cleanupDownloaded,
          appleFmReady: false,
          totalMemoryBytes,
        }),
      );
    } catch {
      Alert.alert('Error', 'Failed to load models');
    } finally {
      hasLoadedRef.current = true;
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadCatalog();
  }, [loadCatalog, completedCount]);

  // Staging only changes between transfers, and every such change (a download ending in error,
  // cancel or completion; a partial download being cleared) also changes `downloads`.
  useEffect(() => {
    if (anyBusy) return;
    let stale = false;
    Promise.all([
      LocalParakeetService.stagedDownloadBytes('ribbon-1'),
      LocalParakeetService.stagedDownloadBytes('v2'),
      LocalParakeetService.stagedDownloadBytes('v3'),
      LocalCohereService.stagedDownloadBytes(),
      ...LOCAL_CLEANUP_MODEL_KEYS.map((key) => LocalCleanupModelService.stagedDownloadBytes(key)),
    ])
      .then(([ribbon1, v2, v3, cohere, ...cleanupStaged]) => {
        if (stale) return;
        const next: Partial<Record<DownloadableModelKey, number>> = {
          'openwhispr-ribbon-1': ribbon1,
          'parakeet-v2': v2,
          'parakeet-v3': v3,
          'cohere-transcribe-2.0-nano': cohere,
        };
        LOCAL_CLEANUP_MODEL_KEYS.forEach((key, index) => {
          next[key] = cleanupStaged[index] ?? 0;
        });
        setStagedBytes(next);
      })
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [downloads, anyBusy]);

  const handleDownload = useCallback(
    async (row: RenderableModelRow) => {
      if (
        row.minMemoryGb !== undefined &&
        deviceMemoryBytes !== null &&
        deviceMemoryBytes < row.minMemoryGb * 0.9 * GIB
      ) {
        const deviceGb = Math.round(deviceMemoryBytes / GIB);
        Alert.alert(
          'Low Device Memory',
          `${row.title} recommends ${row.minMemoryGb} GB+ RAM (this device has about ${deviceGb} GB). It may run slowly or close unexpectedly under memory pressure.`,
          [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Download Anyway',
              onPress: () => {
                safeHaptics('light');
                startDownload(row.key);
              },
            },
          ],
        );
        return;
      }
      safeHaptics('light');
      await startDownload(row.key);
    },
    [deviceMemoryBytes, startDownload],
  );

  // A Download row in Settings opens this screen to start that model's download.
  useEffect(() => {
    if (isLoading || autoStartedRef.current || !params.download) return;
    autoStartedRef.current = true;
    const rows = [
      ...(showSpeech ? speechCatalog.map(speechRow) : []),
      ...(showCleanup ? cleanupCatalog.map(cleanupRow) : []),
    ];
    const row = rows.find((candidate) => candidate.key === params.download);
    if (row && !row.downloaded && !anyBusy) handleDownload(row);
  }, [
    isLoading,
    params.download,
    showSpeech,
    showCleanup,
    speechCatalog,
    cleanupCatalog,
    anyBusy,
    handleDownload,
  ]);

  const handleDelete = useCallback(
    (row: RenderableModelRow) => {
      confirmDestructive(
        'Delete Model',
        `Are you sure you want to delete "${row.title}"?`,
        async () => {
          try {
            if (isLocalCleanupModelKey(row.key)) {
              await LocalCleanupModelService.deleteModel(row.key);
            } else if (row.key === 'whisper-base') {
              await LocalWhisperService.deleteModel('base');
            } else if (row.key === 'cohere-transcribe-2.0-nano') {
              await LocalCohereService.deleteModel();
            } else {
              const version = parakeetVersionForLocalModelKey(row.key);
              if (version) await LocalParakeetService.deleteModel(version);
            }
            useModelDownloadStore.getState().reset(row.key);
            safeHaptics('warning');
            await loadCatalog();
          } catch {
            Alert.alert('Error', 'Failed to delete model');
          }
        },
      );
    },
    [loadCatalog],
  );

  // The delete button only exists for installed models; this is the only way to get the storage
  // back once the user gives up on a download.
  const handleClearPartial = useCallback(
    (row: RenderableModelRow, bytes: number) => {
      confirmDestructive(
        'Clear Partial Download',
        `This removes the ${formatBytes(bytes)} saved from an interrupted "${row.title}" download. The next download starts from the beginning.`,
        async () => {
          // Nothing is transferring for this key, so cancelling only reclaims the staged files and
          // resets the row's error state.
          await cancelDownload(row.key);
          safeHaptics('warning');
        },
        { destructiveLabel: 'Clear' },
      );
    },
    [cancelDownload],
  );

  const renderModelCard = (model: RenderableModelRow): React.JSX.Element => {
    const download = downloads[model.key];
    const isDownloading = download.status === 'downloading' && !model.downloaded;
    const isPreparing = download.status === 'preparing' && !model.downloaded;
    const downloadPercent = Math.round(download.progress * 100);
    const staged = stagedBytes[model.key] ?? 0;
    // Staged bytes are only re-read between transfers, so the label is stale while any download
    // runs.
    const canClearPartial = staged > 0 && !model.downloaded && !anyBusy;

    return (
      <View
        key={model.key}
        style={{ borderCurve: 'continuous' }}
        className="rounded-[10px] bg-secondarySystemGroupedBackground p-4"
      >
        <View className="flex-row items-start justify-between">
          <View className="flex-1 pr-3">
            <View className="mb-1.5 flex-row flex-wrap items-center gap-2">
              <Text className="text-[17px] font-semibold text-label">{model.title}</Text>
              {model.recommended ? (
                <View
                  style={{ borderCurve: 'continuous' }}
                  className="rounded-md bg-brand/15 px-2 py-0.5"
                >
                  <Text className="text-[11px] font-semibold text-brand">Recommended</Text>
                </View>
              ) : null}
              {model.downloaded ? (
                <View
                  style={{ borderCurve: 'continuous' }}
                  className="rounded-md bg-systemGreen/15 px-2 py-0.5"
                >
                  <Text className="text-[11px] font-semibold text-systemGreen">Downloaded</Text>
                </View>
              ) : null}
            </View>
            <Text className="text-sm text-secondaryLabel">{model.description}</Text>
            <View className="mt-0.5 flex-row items-center gap-1">
              <Text className="text-xs text-tertiaryLabel">{model.metaNote}</Text>
              {model.speechModelKey ? <ModelLanguagesButton model={model.speechModelKey} /> : null}
              <Text className="text-xs text-tertiaryLabel">
                · {formatBytes(model.sizeBytes)} on disk
              </Text>
            </View>

            {isDownloading ? (
              <View className="mt-3">
                <View className="h-1.5 overflow-hidden rounded-full bg-quaternarySystemFill">
                  <View
                    className="h-full rounded-full bg-brand"
                    style={{ width: `${Math.max(downloadPercent, 8)}%` }}
                  />
                </View>
                <Text className="mt-1.5 text-right text-xs text-secondaryLabel">
                  {downloadPercent}%
                </Text>
              </View>
            ) : null}

            {isPreparing ? (
              <View className="mt-3 flex-row items-center gap-2">
                <ActivityIndicator size="small" />
                <Text className="text-xs text-secondaryLabel">
                  Preparing model for your device… (one time)
                </Text>
              </View>
            ) : null}

            {download.status === 'error' && download.error ? (
              <Text className="mt-2 text-xs text-systemRed">{download.error}</Text>
            ) : null}

            {canClearPartial ? (
              <>
                <Text className="mt-2 text-xs text-secondaryLabel">
                  {partialDownloadMessage(model.key, staged)}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => handleClearPartial(model, staged)}
                  hitSlop={8}
                  style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
                  className="mt-1 self-start"
                >
                  <Text className="text-xs font-medium text-systemRed">
                    {`Clear partial download (${formatBytes(staged)})`}
                  </Text>
                </Pressable>
              </>
            ) : null}
          </View>

          {model.downloaded ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Delete ${model.title}`}
              onPress={() => handleDelete(model)}
              style={({ pressed }) => ({
                opacity: pressed ? 0.85 : 1,
                transform: [{ scale: pressed ? 0.97 : 1 }],
                borderCurve: 'continuous',
              })}
              className="h-9 w-9 items-center justify-center rounded-lg bg-systemRed/15"
            >
              <SystemIcon name="trash" mdName="Trash2" size={17} color="systemRed" />
            </Pressable>
          ) : isDownloading || isPreparing ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Cancel ${model.title} download`}
              onPress={() => {
                safeHaptics('light');
                cancelDownload(model.key);
              }}
              style={({ pressed }) => ({
                opacity: pressed ? 0.85 : 1,
                transform: [{ scale: pressed ? 0.97 : 1 }],
                borderCurve: 'continuous',
              })}
              className="h-9 items-center justify-center rounded-lg bg-tertiarySystemFill px-2.5"
            >
              <Text className="text-xs font-semibold text-systemRed">Cancel</Text>
            </Pressable>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Download ${model.title}`}
              onPress={() => handleDownload(model)}
              disabled={anyBusy}
              style={({ pressed }) => ({
                opacity: anyBusy ? 0.5 : pressed ? 0.85 : 1,
                transform: [{ scale: pressed ? 0.97 : 1 }],
                borderCurve: 'continuous',
              })}
              className="h-9 w-9 items-center justify-center rounded-lg bg-brand"
            >
              <SystemIcon name="arrow.down.circle.fill" mdName="Download" size={18} color="#FFF" />
            </Pressable>
          )}
        </View>
      </View>
    );
  };

  const screenTitle = kind ? <Stack.Screen options={{ title: SCREEN_TITLES[kind] }} /> : null;

  if (!isAvailable && !isLoading) {
    return (
      <View className="flex-1 items-center justify-center bg-systemBackground px-6">
        {screenTitle}
        <View
          style={[readableColumn, { borderCurve: 'continuous' }]}
          className="w-full rounded-[10px] bg-secondarySystemGroupedBackground p-5"
        >
          <Text className="mb-2 text-center text-base font-semibold text-label">
            On-device models are not available
          </Text>
          <Text className="text-center text-sm text-secondaryLabel">
            Build the app with native modules enabled to use local models.
          </Text>
        </View>
      </View>
    );
  }

  return (
    <ScrollView
      className="flex-1 bg-systemBackground"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={[readableColumn, { padding: 16, paddingBottom: 32 }]}
    >
      {screenTitle}
      <Text className="mb-4 px-1 text-sm text-secondaryLabel">{INTROS[kind ?? 'all']}</Text>

      {busyElsewhere && activeKey ? (
        <Text className="mb-4 px-1 text-sm text-secondaryLabel">
          {`${modelTitle(activeKey)} is downloading. You can download another model when it finishes.`}
        </Text>
      ) : null}

      {isLoading ? (
        <View className="items-center justify-center py-12">
          <ActivityIndicator size="large" />
          <Text className="mt-3 text-sm text-secondaryLabel">Loading models…</Text>
        </View>
      ) : (
        <View className="gap-5">
          {showSpeech && speechCatalog.length > 0 ? (
            <View className="gap-3">
              {kind ? null : (
                <Text className="px-1 text-xs font-semibold uppercase tracking-wider text-secondaryLabel">
                  {SCREEN_TITLES.speech}
                </Text>
              )}
              {speechCatalog.map((model) => renderModelCard(speechRow(model)))}
            </View>
          ) : null}

          {showCleanup && cleanupCatalog.length > 0 ? (
            <View className="gap-3">
              {kind ? null : (
                <Text className="px-1 text-xs font-semibold uppercase tracking-wider text-secondaryLabel">
                  {SCREEN_TITLES.cleanup}
                </Text>
              )}
              {cleanupCatalog.map((model) => renderModelCard(cleanupRow(model)))}
            </View>
          ) : null}
        </View>
      )}

      <View
        style={{ borderCurve: 'continuous' }}
        className="mt-5 rounded-[10px] bg-secondarySystemGroupedBackground p-4"
      >
        <Text className="mb-1.5 text-sm font-semibold text-label">Which model do I need?</Text>
        <Text className="text-xs leading-[18px] text-secondaryLabel">{HELP[kind ?? 'all']}</Text>
        <Pressable
          onPress={() => {
            if (router.canGoBack()) {
              router.back();
            } else {
              router.replace('/(account)');
            }
          }}
          style={({ pressed }) => ({
            opacity: pressed ? 0.85 : 1,
            transform: [{ scale: pressed ? 0.98 : 1 }],
            borderCurve: 'continuous',
          })}
          className="mt-3 items-center rounded-lg bg-tertiarySystemFill py-2.5"
        >
          <Text className="text-sm font-medium text-label">Done</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
