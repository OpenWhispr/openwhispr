import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  View,
  ScrollView,
  Pressable,
  ActivityIndicator,
  Alert,
  Platform,
  StyleSheet,
} from 'react-native';
import { Text } from '@/components/ui/Text';
import { Stack, useLocalSearchParams } from 'expo-router';
import { LocalWhisperService } from '@/services/transcription/LocalWhisperService';
import { LocalParakeetService } from '@/services/transcription/LocalParakeetService';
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
  isLocalCleanupGgufEnabled,
  isLocalCleanupModelKey,
  LOCAL_CLEANUP_MODEL_KEYS,
  LOCAL_CLEANUP_MODEL_TITLES,
  type LocalCleanupCatalogEntry,
  type LocalCleanupModelKey,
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
  type ModelDownloadEntry,
} from '@/store/useModelDownloadStore';
import { confirmDestructive } from '@/lib/alerts';
import { safeHaptics } from '@/lib/utils';
import { ModelLanguagesButton } from '@/components/settings/ModelLanguagesButton';
import { formatBytes, type ModelDownloadKind } from '@/lib/modelDownloadLink';

const MB = 1024 * 1024;
const RIBBON_1_DOWNLOAD_PROGRESS_CAP = 0.95;

function clampProgress(progress: number): number {
  if (!Number.isFinite(progress)) return 0;
  return Math.min(Math.max(progress, 0), 1);
}

function partialDownloadMessage(key: DownloadableModelKey, staged: number): string {
  const reused =
    key === 'parakeet-v2' ||
    key === 'parakeet-v3' ||
    key === 'parakeet-110m' ||
    (key === 'openwhispr-ribbon-1' && staged >= RIBBON_1_ZIP_BYTES);
  return reused
    ? `${formatBytes(staged)} saved from an earlier attempt will be reused.`
    : `${formatBytes(staged)} left from an interrupted download.`;
}

const SCREEN_TITLES: Record<ModelDownloadKind, string> = {
  speech: 'Speech Models',
  cleanup: 'Text Cleanup Models',
};

const SPEECH_HELP =
  Platform.OS === 'ios'
    ? 'One speech model is enough — Local Mode picks the right engine from your dictation language. OpenWhispr Ribbon 1 covers English and 24 European languages; Whisper base covers ~99 languages.'
    : 'Whisper base runs offline speech recognition across ~99 languages.';
const CLEANUP_HELP =
  'One OpenWhispr Text Edit model is enough. 0.8B is the fastest and smallest, 2B balances speed and accuracy, and 4B is the most accurate.';
const HELP: Record<ModelDownloadKind | 'all', string> = {
  all: `${SPEECH_HELP} ${CLEANUP_HELP}`,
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
  kind: ModelDownloadKind;
  title: string;
  description: string;
  metaNote: string;
  sizeBytes: number;
  downloadBytes: number;
  downloaded: boolean;
  speechModelKey?: LocalModelKey;
}

interface ActivePhase {
  title: string;
  subtitle: string;
  percent: number;
  indeterminate: boolean;
}

function getActivePhase(row: RenderableModelRow, download: ModelDownloadEntry): ActivePhase | null {
  if (row.downloaded) return null;
  const progress = clampProgress(download.progress);
  if (download.status === 'preparing') {
    return {
      title: 'Preparing model for your device…',
      subtitle: 'One-time setup',
      percent: 100,
      indeterminate: true,
    };
  }
  if (download.status === 'downloading') {
    if (row.key === 'openwhispr-ribbon-1' && progress >= RIBBON_1_DOWNLOAD_PROGRESS_CAP) {
      return {
        title: 'Verifying & unpacking…',
        subtitle: 'Extracting model weights',
        percent: 100,
        indeterminate: true,
      };
    }
    const percent = Math.round(progress * 100);
    const totalMb = Math.round(row.downloadBytes / MB);
    const transferFraction =
      row.key === 'openwhispr-ribbon-1'
        ? Math.min(progress / RIBBON_1_DOWNLOAD_PROGRESS_CAP, 1)
        : progress;
    const doneMb = Math.min(Math.round(totalMb * transferFraction), totalMb);
    const transferNote =
      Platform.OS === 'ios' ? 'Keep app open while downloading' : 'Continues in background';
    return {
      title: `Downloading · ${percent}%`,
      subtitle: `${doneMb} of ${totalMb} MB · ${transferNote}`,
      percent,
      indeterminate: false,
    };
  }
  return null;
}

function speechRow(model: LocalModelCatalogEntry): RenderableModelRow {
  return {
    key: model.key,
    kind: 'speech',
    title: model.title,
    description: model.description,
    metaNote: model.languagesNote,
    sizeBytes: model.sizeBytes,
    downloadBytes: model.key === 'openwhispr-ribbon-1' ? RIBBON_1_ZIP_BYTES : model.sizeBytes,
    downloaded: model.downloaded,
    speechModelKey: model.key,
  };
}

function cleanupRow(model: LocalCleanupCatalogEntry): RenderableModelRow {
  return {
    key: model.key,
    kind: 'cleanup',
    title: model.title,
    description: model.description.replace(/\s*\(\d+\s*GB\+\s*RAM\)/i, ''),
    metaNote: 'On-device cleanup',
    sizeBytes: model.sizeBytes,
    downloadBytes: model.sizeBytes,
    downloaded: model.downloaded,
  };
}

interface ModelRowCallbacks {
  anyBusy: boolean;
  onDownload: (row: RenderableModelRow) => void;
  onCancel: (key: DownloadableModelKey) => void;
  onDelete: (row: RenderableModelRow) => void;
  onClearPartial: (row: RenderableModelRow, bytes: number) => void;
}

function ErrorCallout({
  model,
  error,
  staged,
  canClearPartial,
  anyBusy,
  onDownload,
  onClearPartial,
}: {
  model: RenderableModelRow;
  error?: string;
  staged: number;
  canClearPartial: boolean;
  anyBusy: boolean;
  onDownload: (row: RenderableModelRow) => void;
  onClearPartial: (row: RenderableModelRow, bytes: number) => void;
}): React.JSX.Element {
  return (
    <View style={styles.errorCallout} className="mt-3 gap-2.5 rounded-xl p-3">
      <View className="flex-row items-start gap-2">
        <View className="mt-0.5">
          <SystemIcon
            name="exclamationmark.circle"
            mdName="AlertCircle"
            size={15}
            color="systemRed"
          />
        </View>
        <View className="flex-1 gap-1">
          <Text className="text-xs leading-[17px] text-systemRed">
            {error || 'Download failed. Please try again.'}
          </Text>
          {canClearPartial ? (
            <Text className="text-xs text-secondaryLabel">
              {partialDownloadMessage(model.key, staged)}
            </Text>
          ) : null}
        </View>
      </View>

      <View className="flex-row flex-wrap items-center gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Retry ${model.title}`}
          onPress={() => onDownload(model)}
          disabled={anyBusy}
          style={({ pressed }) => [
            styles.continuous,
            {
              opacity: anyBusy ? 0.5 : pressed ? 0.85 : 1,
              transform: [{ scale: pressed ? 0.98 : 1 }],
            },
          ]}
          className="min-w-[120px] flex-1 flex-row items-center justify-center gap-1.5 rounded-lg bg-brand px-3 py-2"
        >
          <SystemIcon name="arrow.clockwise" mdName="RefreshCw" size={13} color="#FFF" />
          <Text className="text-xs font-semibold text-white">Try Again</Text>
        </Pressable>

        {canClearPartial ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Clear partial download for ${model.title}`}
            onPress={() => onClearPartial(model, staged)}
            style={({ pressed }) => [
              styles.continuous,
              {
                opacity: pressed ? 0.8 : 1,
                transform: [{ scale: pressed ? 0.98 : 1 }],
              },
            ]}
            className="rounded-lg border border-separator bg-secondarySystemGroupedBackground px-3 py-2"
          >
            <Text className="text-xs font-medium text-systemRed">
              {`Clear ${formatBytes(staged)}`}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function PartialDownloadNotice({
  model,
  staged,
  onClearPartial,
}: {
  model: RenderableModelRow;
  staged: number;
  onClearPartial: (row: RenderableModelRow, bytes: number) => void;
}): React.JSX.Element {
  return (
    <View className="mt-2.5 gap-1">
      <Text className="text-xs text-secondaryLabel">
        {partialDownloadMessage(model.key, staged)}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Clear partial download for ${model.title}`}
        onPress={() => onClearPartial(model, staged)}
        hitSlop={8}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        className="self-start"
      >
        <Text className="text-xs font-medium text-systemRed">
          {`Clear partial download (${formatBytes(staged)})`}
        </Text>
      </Pressable>
    </View>
  );
}

function HeroModelCard({
  model,
  download,
  staged,
  callbacks,
}: {
  model: RenderableModelRow;
  download: ModelDownloadEntry;
  staged: number;
  callbacks: ModelRowCallbacks;
}): React.JSX.Element {
  const phase = getActivePhase(model, download);
  const isError = !model.downloaded && !phase && download.status === 'error';
  const canClearPartial = staged > 0 && !model.downloaded && !callbacks.anyBusy;

  return (
    <View style={styles.heroCardShadow} className="bg-secondarySystemGroupedBackground">
      <View
        style={styles.continuous}
        className="overflow-hidden rounded-[16px] border border-brand/25 bg-secondarySystemGroupedBackground p-4"
      >
        <View className="flex-row items-start gap-3">
          <View
            style={styles.continuous}
            className="h-10 w-10 items-center justify-center rounded-xl bg-brand"
          >
            <SystemIcon
              name={model.kind === 'speech' ? 'waveform' : 'sparkles'}
              mdName={model.kind === 'speech' ? 'AudioLines' : 'Sparkles'}
              size={19}
              color="#FFF"
            />
          </View>

          <View className="flex-1">
            <Text className="text-[17px] font-semibold leading-snug text-label">{model.title}</Text>
            <Text className="mt-0.5 text-xs leading-[17px] text-secondaryLabel">
              {model.description}
            </Text>
            <View className="mt-2 flex-row flex-wrap items-center gap-1">
              <Text className="text-xs text-secondaryLabel">{model.metaNote}</Text>
              {model.speechModelKey ? <ModelLanguagesButton model={model.speechModelKey} /> : null}
              <Text className="text-xs text-tertiaryLabel">·</Text>
              <Text className="text-xs text-secondaryLabel">{formatBytes(model.sizeBytes)}</Text>
            </View>
          </View>
        </View>

        {model.downloaded ? (
          <View className="mt-3.5 flex-row items-center justify-between border-t border-separator pt-3">
            <View className="flex-row items-center gap-1.5">
              <View
                style={styles.installedBadgeTint}
                className="h-5 w-5 items-center justify-center rounded-full"
              >
                <SystemIcon name="checkmark" mdName="Check" size={11} color="systemGreen" />
              </View>
              <Text className="text-xs font-semibold text-systemGreen">Downloaded</Text>
            </View>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Delete ${model.title}`}
              onPress={() => callbacks.onDelete(model)}
              hitSlop={8}
              style={({ pressed }) => [
                styles.continuous,
                styles.destructiveTint,
                {
                  opacity: pressed ? 0.85 : 1,
                  transform: [{ scale: pressed ? 0.97 : 1 }],
                },
              ]}
              className="flex-row items-center gap-1.5 rounded-lg px-2.5 py-1.5"
            >
              <SystemIcon name="trash" mdName="Trash2" size={13} color="systemRed" />
              <Text className="text-xs font-medium text-systemRed">Delete</Text>
            </Pressable>
          </View>
        ) : phase ? (
          <View
            style={styles.continuous}
            className="mt-3.5 gap-2.5 rounded-xl bg-tertiarySystemFill p-3"
          >
            <View className="flex-row items-center justify-between gap-2">
              <View className="flex-1">
                <View className="flex-row items-center gap-1.5">
                  {phase.indeterminate ? <ActivityIndicator size="small" /> : null}
                  <Text className="text-xs font-semibold text-label">{phase.title}</Text>
                </View>
                <Text numberOfLines={1} className="mt-0.5 text-xs text-secondaryLabel">
                  {phase.subtitle}
                </Text>
              </View>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Cancel ${model.title} download`}
                onPress={() => callbacks.onCancel(model.key)}
                hitSlop={8}
                style={({ pressed }) => [
                  styles.continuous,
                  {
                    opacity: pressed ? 0.8 : 1,
                    transform: [{ scale: pressed ? 0.97 : 1 }],
                  },
                ]}
                className="rounded-lg border border-separator bg-secondarySystemGroupedBackground px-2.5 py-1.5"
              >
                <Text className="text-xs font-semibold text-systemRed">Cancel</Text>
              </Pressable>
            </View>

            <View className="h-2 overflow-hidden rounded-full bg-quaternarySystemFill">
              <View
                className={
                  phase.indeterminate
                    ? 'h-full rounded-full bg-brand/70'
                    : 'h-full rounded-full bg-brand'
                }
                style={{ width: `${Math.max(phase.percent, 6)}%` }}
              />
            </View>
          </View>
        ) : isError ? (
          <ErrorCallout
            model={model}
            error={download.error}
            staged={staged}
            canClearPartial={canClearPartial}
            anyBusy={callbacks.anyBusy}
            onDownload={callbacks.onDownload}
            onClearPartial={callbacks.onClearPartial}
          />
        ) : (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Download ${model.title}`}
              onPress={() => callbacks.onDownload(model)}
              disabled={callbacks.anyBusy}
              style={({ pressed }) => [
                styles.continuous,
                {
                  opacity: callbacks.anyBusy ? 0.45 : pressed ? 0.85 : 1,
                  transform: [{ scale: pressed ? 0.98 : 1 }],
                },
              ]}
              className="mt-3.5 w-full flex-row items-center justify-center gap-2 rounded-xl bg-brand py-2.5"
            >
              <SystemIcon name="arrow.down.circle.fill" mdName="Download" size={16} color="#FFF" />
              <Text className="text-sm font-semibold text-white">
                {`Download · ${formatBytes(model.sizeBytes)}`}
              </Text>
            </Pressable>
            {canClearPartial ? (
              <PartialDownloadNotice
                model={model}
                staged={staged}
                onClearPartial={callbacks.onClearPartial}
              />
            ) : null}
          </>
        )}
      </View>
    </View>
  );
}

function OtherModelRow({
  model,
  download,
  staged,
  callbacks,
}: {
  model: RenderableModelRow;
  download: ModelDownloadEntry;
  staged: number;
  callbacks: ModelRowCallbacks;
}): React.JSX.Element {
  const phase = getActivePhase(model, download);
  const isError = !model.downloaded && !phase && download.status === 'error';
  const canClearPartial = staged > 0 && !model.downloaded && !callbacks.anyBusy;

  return (
    <View className="px-4 py-3">
      <View className="flex-row items-center justify-between gap-3">
        <View className="flex-1">
          <Text className="text-[15px] font-medium text-label">{model.title}</Text>
          <Text className="mt-0.5 text-xs text-tertiaryLabel">{model.description}</Text>

          {phase ? (
            <View className="mt-1 flex-row items-center gap-1.5">
              {phase.indeterminate ? <ActivityIndicator size="small" /> : null}
              <Text className="text-xs font-medium text-brand">{phase.title}</Text>
            </View>
          ) : model.downloaded ? (
            <View className="mt-1 flex-row flex-wrap items-center gap-1">
              <Text className="text-xs font-medium text-systemGreen">Downloaded</Text>
              <Text className="text-xs text-tertiaryLabel">·</Text>
              {model.speechModelKey ? (
                <>
                  <Text className="text-xs text-secondaryLabel">{model.metaNote}</Text>
                  <ModelLanguagesButton model={model.speechModelKey} />
                  <Text className="text-xs text-tertiaryLabel">·</Text>
                </>
              ) : null}
              <Text className="text-xs font-medium text-systemGreen">
                {formatBytes(model.sizeBytes)}
              </Text>
            </View>
          ) : (
            <View className="mt-1 flex-row flex-wrap items-center gap-1">
              <Text className="text-xs text-secondaryLabel">{model.metaNote}</Text>
              {model.speechModelKey ? <ModelLanguagesButton model={model.speechModelKey} /> : null}
              <Text className="text-xs text-tertiaryLabel">·</Text>
              <Text className="text-xs text-secondaryLabel">{formatBytes(model.sizeBytes)}</Text>
            </View>
          )}
        </View>

        {model.downloaded ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Delete ${model.title}`}
            onPress={() => callbacks.onDelete(model)}
            hitSlop={8}
            style={({ pressed }) => [
              styles.destructiveTint,
              {
                opacity: pressed ? 0.85 : 1,
                transform: [{ scale: pressed ? 0.96 : 1 }],
              },
            ]}
            className="h-8 w-8 items-center justify-center rounded-full"
          >
            <SystemIcon name="trash" mdName="Trash2" size={15} color="systemRed" />
          </Pressable>
        ) : phase ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Cancel ${model.title} download`}
            onPress={() => callbacks.onCancel(model.key)}
            hitSlop={8}
            style={({ pressed }) => ({
              opacity: pressed ? 0.85 : 1,
              transform: [{ scale: pressed ? 0.96 : 1 }],
            })}
            className="flex-row items-center gap-1.5 rounded-full bg-tertiarySystemFill px-3 py-1.5"
          >
            <View className="h-2 w-2 rounded-[2px] bg-systemRed" />
            <Text className="text-xs font-semibold text-systemRed">Cancel</Text>
          </Pressable>
        ) : isError ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Download ${model.title}`}
            onPress={() => callbacks.onDownload(model)}
            disabled={callbacks.anyBusy}
            hitSlop={8}
            style={({ pressed }) => ({
              opacity: callbacks.anyBusy ? 0.4 : pressed ? 0.8 : 1,
              transform: [{ scale: pressed ? 0.96 : 1 }],
            })}
            className="rounded-full bg-brand/15 px-3.5 py-1.5"
          >
            <Text className="text-xs font-semibold text-brand">Get</Text>
          </Pressable>
        )}
      </View>

      {phase ? (
        <View className="mt-2.5 gap-1">
          <View className="h-1.5 overflow-hidden rounded-full bg-quaternarySystemFill">
            <View
              className={
                phase.indeterminate
                  ? 'h-full rounded-full bg-brand/70'
                  : 'h-full rounded-full bg-brand'
              }
              style={{ width: `${Math.max(phase.percent, 6)}%` }}
            />
          </View>
          <Text numberOfLines={1} className="text-[11px] text-secondaryLabel">
            {phase.subtitle}
          </Text>
        </View>
      ) : null}

      {isError ? (
        <ErrorCallout
          model={model}
          error={download.error}
          staged={staged}
          canClearPartial={canClearPartial}
          anyBusy={callbacks.anyBusy}
          onDownload={callbacks.onDownload}
          onClearPartial={callbacks.onClearPartial}
        />
      ) : canClearPartial ? (
        <PartialDownloadNotice
          model={model}
          staged={staged}
          onClearPartial={callbacks.onClearPartial}
        />
      ) : null}
    </View>
  );
}

function ModelCardList({
  rows,
  downloads,
  stagedBytes,
  callbacks,
}: {
  rows: RenderableModelRow[];
  downloads: Record<DownloadableModelKey, ModelDownloadEntry>;
  stagedBytes: Partial<Record<DownloadableModelKey, number>>;
  callbacks: ModelRowCallbacks;
}): React.JSX.Element {
  return (
    <View style={styles.insetCardShadow} className="bg-secondarySystemGroupedBackground">
      <View
        style={styles.continuous}
        className="overflow-hidden rounded-[14px] border border-separator"
      >
        {rows.map((model, index) => (
          <React.Fragment key={model.key}>
            {index > 0 ? <View className="ml-4 h-px bg-separator" /> : null}
            <OtherModelRow
              model={model}
              download={downloads[model.key]}
              staged={stagedBytes[model.key] ?? 0}
              callbacks={callbacks}
            />
          </React.Fragment>
        ))}
      </View>
    </View>
  );
}

function ModelGroup({
  rows,
  recommendedLabel,
  otherLabel,
  downloads,
  stagedBytes,
  callbacks,
}: {
  rows: RenderableModelRow[];
  recommendedLabel: string;
  otherLabel: string;
  downloads: Record<DownloadableModelKey, ModelDownloadEntry>;
  stagedBytes: Partial<Record<DownloadableModelKey, number>>;
  callbacks: ModelRowCallbacks;
}): React.JSX.Element | null {
  if (rows.length === 0) return null;
  const [hero, ...others] = rows;

  return (
    <View className="gap-5">
      <View className="gap-1.5">
        <Text className="px-2 text-xs font-semibold uppercase tracking-wider text-secondaryLabel">
          {recommendedLabel}
        </Text>
        <HeroModelCard
          model={hero}
          download={downloads[hero.key]}
          staged={stagedBytes[hero.key] ?? 0}
          callbacks={callbacks}
        />
      </View>

      {others.length > 0 ? (
        <View className="gap-1.5">
          <Text className="px-2 text-xs font-semibold uppercase tracking-wider text-secondaryLabel">
            {otherLabel}
          </Text>
          <ModelCardList
            rows={others}
            downloads={downloads}
            stagedBytes={stagedBytes}
            callbacks={callbacks}
          />
        </View>
      ) : null}
    </View>
  );
}

export default function ModelDownloadScreen() {
  const params = useLocalSearchParams<{ kind?: string; download?: string }>();
  const kind = parseKind(params.kind);
  const showSpeech = kind !== 'cleanup';
  const showCleanup = kind !== 'speech';
  const [speechRows, setSpeechRows] = useState<RenderableModelRow[]>([]);
  const [cleanupRows, setCleanupRows] = useState<RenderableModelRow[]>([]);
  const [cleanupAvailable, setCleanupAvailable] = useState(() =>
    LocalCleanupModelService.isAvailable(),
  );
  const [isLoading, setIsLoading] = useState(true);
  const [isAvailable, setIsAvailable] = useState(false);
  const [helpExpanded, setHelpExpanded] = useState(false);
  // Bytes a failed or interrupted download left staged, per key (absent = none).
  const [stagedBytes, setStagedBytes] = useState<Partial<Record<DownloadableModelKey, number>>>({});
  const hasLoadedRef = useRef(false);
  const mountedRef = useRef(true);
  const stagedReadIdRef = useRef(0);
  const downloads = useModelDownloadStore((state) => state.downloads);
  const completedCount = useModelDownloadStore((state) => state.completedCount);
  const startDownload = useModelDownloadStore((state) => state.startDownload);
  const cancelDownload = useModelDownloadStore((state) => state.cancelDownload);
  const activeKey = (Object.keys(downloads) as DownloadableModelKey[]).find((key) =>
    isActiveDownload(downloads[key]),
  );
  const anyBusy = activeKey !== undefined;
  // Downloads run one at a time, so a filtered screen says when the one blocking it isn't listed.
  // Skip on the delete-only disabled cleanup screen where nothing can be downloaded anyway.
  const busyElsewhere =
    kind !== undefined &&
    activeKey !== undefined &&
    isLocalCleanupModelKey(activeKey) !== (kind === 'cleanup') &&
    (kind !== 'cleanup' || cleanupAvailable);
  const autoStartedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadCatalog = useCallback(async () => {
    try {
      if (!hasLoadedRef.current) {
        setIsLoading(true);
      }
      const speechAvailable = LocalTranscriptionService.isAvailable();
      const nextCleanupAvailable = LocalCleanupModelService.isAvailable();
      const ggufEnabled = isLocalCleanupGgufEnabled();
      setCleanupAvailable(nextCleanupAvailable);

      if (showCleanup && !ggufEnabled) {
        await LocalCleanupModelService.clearOrphanedStagedDownloads().catch(() => undefined);
      }

      const [speechAvailability, cleanupDownloaded, legacyCleanupSizes, totalMemoryBytes] =
        await Promise.all([
          speechAvailable ? LocalTranscriptionService.getAvailability() : Promise.resolve(null),
          showCleanup && nextCleanupAvailable
            ? LocalCleanupModelService.getDownloadedMap().catch(() => null)
            : Promise.resolve(null),
          // Still inspect disk when GGUF cleanup is gated off on iOS (including truncated or older
          // revisions) so users who previously downloaded a GGUF can delete it to reclaim space.
          showCleanup && !ggufEnabled
            ? LocalCleanupModelService.getLegacyCleanupFileSizes().catch(() => null)
            : Promise.resolve(null),
          showCleanup && nextCleanupAvailable ? getDeviceTotalMemoryBytes() : Promise.resolve(null),
        ]);
      if (!mountedRef.current) return;

      let nextCleanupRows: RenderableModelRow[] = [];
      if (nextCleanupAvailable && cleanupDownloaded) {
        nextCleanupRows = getLocalCleanupCatalog({
          llamaSupported: true,
          downloaded: cleanupDownloaded,
          appleFmReady: false,
          totalMemoryBytes,
        }).map(cleanupRow);
      } else if (!ggufEnabled && legacyCleanupSizes) {
        const legacyDownloaded = Object.fromEntries(
          LOCAL_CLEANUP_MODEL_KEYS.map((key) => [key, (legacyCleanupSizes[key] ?? 0) > 0]),
        ) as Record<LocalCleanupModelKey, boolean>;
        nextCleanupRows = getLocalCleanupCatalog({
          llamaSupported: true,
          downloaded: legacyDownloaded,
          appleFmReady: false,
          totalMemoryBytes: null,
        })
          .filter((entry) => entry.downloaded)
          .map((entry) => {
            const actualBytes = legacyCleanupSizes[entry.key] || entry.sizeBytes;
            return { ...cleanupRow(entry), sizeBytes: actualBytes, downloadBytes: actualBytes };
          });
      }

      const hasCleanupContent = nextCleanupAvailable || nextCleanupRows.length > 0;
      setIsAvailable(
        kind === 'cleanup'
          ? hasCleanupContent
          : kind === 'speech'
            ? speechAvailable
            : speechAvailable || hasCleanupContent,
      );

      setSpeechRows(
        speechAvailability
          ? getLocalModelCatalog(getPreferredTranscriptionLanguages(), speechAvailability).map(
              speechRow,
            )
          : [],
      );
      setCleanupRows(nextCleanupRows);
    } catch {
      if (mountedRef.current) {
        Alert.alert('Error', 'Failed to load models');
      }
    } finally {
      if (mountedRef.current) {
        hasLoadedRef.current = true;
        setIsLoading(false);
      }
    }
  }, [kind, showCleanup]);

  useEffect(() => {
    loadCatalog();
  }, [loadCatalog, completedCount]);

  const refreshStagedBytes = useCallback(async () => {
    const readId = ++stagedReadIdRef.current;
    try {
      const checkCleanupStaged = LocalCleanupModelService.isAvailable();
      const [ribbon1, v2, v3, p110m, ...cleanupStaged] = await Promise.all([
        LocalParakeetService.stagedDownloadBytes('ribbon-1'),
        LocalParakeetService.stagedDownloadBytes('v2'),
        LocalParakeetService.stagedDownloadBytes('v3'),
        LocalParakeetService.stagedDownloadBytes('110m'),
        ...(checkCleanupStaged
          ? LOCAL_CLEANUP_MODEL_KEYS.map((key) => LocalCleanupModelService.stagedDownloadBytes(key))
          : []),
      ]);
      if (!mountedRef.current || stagedReadIdRef.current !== readId) return;
      const next: Partial<Record<DownloadableModelKey, number>> = {
        'openwhispr-ribbon-1': ribbon1,
        'parakeet-v2': v2,
        'parakeet-v3': v3,
        'parakeet-110m': p110m,
      };
      if (checkCleanupStaged) {
        LOCAL_CLEANUP_MODEL_KEYS.forEach((key, index) => {
          next[key] = cleanupStaged[index] ?? 0;
        });
      }
      setStagedBytes(next);
    } catch {
      // Ignore transient filesystem read errors; next transition will re-read.
    }
  }, []);

  // Staging only changes between transfers, and every such change (a download ending in error,
  // cancel or completion; a partial download being cleared) also changes `downloads`.
  useEffect(() => {
    if (anyBusy) return;
    refreshStagedBytes();
  }, [downloads, anyBusy, refreshStagedBytes]);

  const handleDownload = useCallback(
    async (row: RenderableModelRow) => {
      safeHaptics('light');
      await startDownload(row.key);
    },
    [startDownload],
  );

  const handleCancel = useCallback(
    async (key: DownloadableModelKey) => {
      safeHaptics('light');
      await cancelDownload(key);
      // cancelDownload marks the store idle before async native/file deletion completes;
      // re-read once deletion finishes so cleared staged bytes don't linger.
      if (!Object.values(useModelDownloadStore.getState().downloads).some(isActiveDownload)) {
        await refreshStagedBytes();
      }
    },
    [cancelDownload, refreshStagedBytes],
  );

  // A Download row in Settings opens this screen to start that model's download.
  // Leave errored rows alone so the failure message stays visible until the user retries.
  useEffect(() => {
    if (isLoading || autoStartedRef.current || !params.download) return;
    autoStartedRef.current = true;
    const rows = [...(showSpeech ? speechRows : []), ...(showCleanup ? cleanupRows : [])];
    const row = rows.find((candidate) => candidate.key === params.download);
    const currentStatus = row ? useModelDownloadStore.getState().downloads[row.key].status : null;
    if (row && !row.downloaded && !anyBusy && currentStatus !== 'error') {
      handleDownload(row);
    }
  }, [
    isLoading,
    params.download,
    showSpeech,
    showCleanup,
    speechRows,
    cleanupRows,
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
          if (!Object.values(useModelDownloadStore.getState().downloads).some(isActiveDownload)) {
            await refreshStagedBytes();
          }
        },
        { destructiveLabel: 'Clear' },
      );
    },
    [cancelDownload, refreshStagedBytes],
  );

  const callbacks: ModelRowCallbacks = {
    anyBusy,
    onDownload: handleDownload,
    onCancel: handleCancel,
    onDelete: handleDelete,
    onClearPartial: handleClearPartial,
  };

  const screenTitle = kind ? <Stack.Screen options={{ title: SCREEN_TITLES[kind] }} /> : null;

  if (!isAvailable && !isLoading) {
    return (
      <View className="flex-1 items-center justify-center bg-systemBackground px-6">
        {screenTitle}
        <View
          style={[readableColumn, styles.insetCardShadow]}
          className="w-full bg-secondarySystemGroupedBackground"
        >
          <View
            style={styles.continuous}
            className="rounded-[14px] border border-separator bg-secondarySystemGroupedBackground p-5"
          >
            <Text className="mb-2 text-center text-base font-semibold text-label">
              {kind === 'cleanup' && !isLocalCleanupGgufEnabled()
                ? 'No unused cleanup models'
                : 'On-device models are not available'}
            </Text>
            <Text className="text-center text-sm text-secondaryLabel">
              {kind === 'cleanup' && !isLocalCleanupGgufEnabled()
                ? 'On-device text cleanup models are currently unavailable.'
                : 'Build the app with native modules enabled to use local models.'}
            </Text>
          </View>
        </View>
      </View>
    );
  }

  return (
    <ScrollView
      className="flex-1 bg-systemBackground"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={[readableColumn, styles.scrollContent]}
    >
      {screenTitle}

      {busyElsewhere && activeKey ? (
        <View
          style={styles.continuous}
          className="mb-4 rounded-xl border border-separator bg-secondarySystemGroupedBackground px-3.5 py-2.5"
        >
          <Text className="text-xs leading-[18px] text-secondaryLabel">
            {`${modelTitle(activeKey)} is downloading. You can download another model when it finishes.`}
          </Text>
        </View>
      ) : null}

      {isLoading ? (
        <View className="items-center justify-center py-12">
          <ActivityIndicator size="large" />
          <Text className="mt-3 text-sm text-secondaryLabel">Loading models…</Text>
        </View>
      ) : (
        <View className="gap-6">
          {showSpeech && speechRows.length > 0 ? (
            <ModelGroup
              rows={speechRows}
              recommendedLabel={kind ? 'Recommended' : 'Speech Models · Recommended'}
              otherLabel={kind ? 'Other Models' : 'Other Speech Models'}
              downloads={downloads}
              stagedBytes={stagedBytes}
              callbacks={callbacks}
            />
          ) : null}

          {showCleanup && cleanupRows.length > 0 ? (
            cleanupAvailable ? (
              <ModelGroup
                rows={cleanupRows}
                recommendedLabel={kind ? 'Recommended' : 'Text Cleanup · Recommended'}
                otherLabel={kind ? 'Other Models' : 'Other Text Cleanup Models'}
                downloads={downloads}
                stagedBytes={stagedBytes}
                callbacks={callbacks}
              />
            ) : (
              <View className="gap-1.5">
                <Text className="px-2 text-xs font-semibold uppercase tracking-wider text-secondaryLabel">
                  Unused Cleanup Models
                </Text>
                <ModelCardList
                  rows={cleanupRows}
                  downloads={downloads}
                  stagedBytes={stagedBytes}
                  callbacks={callbacks}
                />
                <Text className="px-2 pt-0.5 text-xs leading-[18px] text-secondaryLabel">
                  On-device text cleanup models are no longer in use. Delete them to free up
                  storage.
                </Text>
              </View>
            )
          ) : null}
        </View>
      )}

      {!isLoading &&
      ((showSpeech && speechRows.length > 0) ||
        (showCleanup && cleanupAvailable && cleanupRows.length > 0)) ? (
        <View className="mt-5 px-2">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: helpExpanded }}
            onPress={() => setHelpExpanded((prev) => !prev)}
            hitSlop={8}
            style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
            className="flex-row items-center gap-1 self-start py-1"
          >
            <Text className="text-xs font-medium text-brand">Which model do I need?</Text>
            <SystemIcon
              name={helpExpanded ? 'chevron.down' : 'chevron.right'}
              mdName={helpExpanded ? 'ChevronDown' : 'ChevronRight'}
              size={12}
              color="brand"
            />
          </Pressable>
          {helpExpanded ? (
            <Text className="mt-1.5 text-xs leading-[18px] text-secondaryLabel">
              {kind === 'cleanup'
                ? HELP.cleanup
                : kind === 'speech' || !cleanupAvailable || cleanupRows.length === 0
                  ? HELP.speech
                  : HELP.all}
            </Text>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  heroCardShadow: {
    borderRadius: 16,
    borderCurve: 'continuous',
    boxShadow: '0px 2px 8px rgba(0, 0, 0, 0.10)',
  },
  insetCardShadow: {
    borderRadius: 14,
    borderCurve: 'continuous',
    boxShadow: '0px 2px 8px rgba(0, 0, 0, 0.10)',
  },
  continuous: {
    borderCurve: 'continuous',
  },
  // Explicit RGBA tints because systemRed/systemGreen in tailwind.config.js are PlatformColor
  // tokens, which Tailwind 3.4 cannot apply opacity modifiers to.
  errorCallout: {
    backgroundColor: 'rgba(255, 59, 48, 0.10)',
    borderColor: 'rgba(255, 59, 48, 0.25)',
    borderWidth: 1,
    borderCurve: 'continuous',
  },
  destructiveTint: {
    backgroundColor: 'rgba(255, 59, 48, 0.14)',
  },
  installedBadgeTint: {
    backgroundColor: 'rgba(52, 199, 89, 0.15)',
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 36,
  },
});
