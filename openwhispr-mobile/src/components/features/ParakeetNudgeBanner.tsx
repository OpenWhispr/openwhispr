import { useEffect, useState, useCallback } from 'react';
import { ActivityIndicator, Pressable, View } from 'react-native';
import { router } from 'expo-router';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useThemePalette } from '@/hooks/useThemePalette';
import { useConfigStore } from '@/store/useConfigStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import {
  useModelDownloadStore,
  type DownloadableModelKey,
  type LocalModelKey,
  type ModelDownloadEntry,
} from '@/store/useModelDownloadStore';
import { LocalTranscriptionService } from '@/services/transcription/LocalTranscriptionService';
import { getPreferredTranscriptionLanguages } from '@/lib/transcriptionLanguage';
import { detectPreferredLanguages } from '@/lib/deviceLanguages';
import { isLocalCleanupModelKey } from '@/lib/localCleanupCatalog';
import { LOCAL_MODEL_TITLES } from '@/lib/localModelCatalog';
import { getParakeetNudge, type ParakeetNudge } from '@/lib/parakeetNudges';
import { LANGUAGES } from '@/lib/languages';
import { safeHaptics } from '@/lib/utils';
import { modelDownloadHref } from '@/lib/modelDownloadLink';

/** "en" → "English" (the app list only has regional entries like en-US; drop the region). */
function labelForBaseCode(code: string | undefined): string | null {
  if (!code) return null;
  const match = LANGUAGES.find(
    (language) => language.code === code || language.code.startsWith(`${code}-`),
  );
  return match ? match.label.replace(/\s*\(.*\)$/, '') : null;
}

/**
 * Home banner steering private-mode users toward Parakeet: "pick a language" (selection routes
 * to Whisper), "download the faster model" (qualifying language, model not installed), both
 * one-time, or "download a model" while nothing downloaded covers the languages. Decision logic
 * lives in lib/parakeetNudges; this component owns dismissal writes and navigation.
 */
export function ParakeetNudgeBanner() {
  const { palette } = useThemePalette();
  const config = useConfigStore((s) => s.config);
  const updateConfig = useConfigStore((s) => s.updateConfig);
  const activeMode = useProcessingModeStore((s) => s.activeMode);
  const downloads = useModelDownloadStore((s) => s.downloads);
  const startDownload = useModelDownloadStore((s) => s.startDownload);
  const resetDownload = useModelDownloadStore((s) => s.reset);
  const downloadCompletedCount = useModelDownloadStore((s) => s.completedCount);
  const [nudge, setNudge] = useState<ParakeetNudge | null>(null);
  const [availabilityChecked, setAvailabilityChecked] = useState(false);

  const speechEntries = (
    Object.entries(downloads) as [DownloadableModelKey, ModelDownloadEntry][]
  ).filter(([key]) => !isLocalCleanupModelKey(key)) as [LocalModelKey, ModelDownloadEntry][];

  const activeTransfer = speechEntries.find(
    ([, entry]) => entry.status === 'downloading' || entry.status === 'preparing',
  );
  const failedTransfer = speechEntries.find(([, entry]) => entry.status === 'error');
  const isTransferring = Boolean(activeTransfer);

  useEffect(() => {
    if (!config || activeMode !== 'private' || isTransferring) {
      setNudge(null);
      setAvailabilityChecked(false);
      return;
    }
    let cancelled = false;
    LocalTranscriptionService.getAvailability()
      .then((availability) => {
        if (cancelled) return;
        setNudge(
          getParakeetNudge({
            activeMode,
            languages: getPreferredTranscriptionLanguages(),
            deviceLanguages: detectPreferredLanguages(),
            availability,
            config,
          }),
        );
        setAvailabilityChecked(true);
      })
      .catch(() => {
        if (!cancelled) {
          setNudge(null);
          setAvailabilityChecked(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [config, activeMode, downloadCompletedCount, isTransferring]);

  const dismiss = useCallback(() => {
    if (!nudge) return;
    safeHaptics('light');
    setNudge(null);
    updateConfig(
      nudge.kind === 'pick-language'
        ? { parakeetAutoLanguageNudgeDismissedAt: new Date().toISOString() }
        : { parakeetUpgradeNudgeDismissedAt: new Date().toISOString() },
    );
  }, [nudge, updateConfig]);

  const openCta = useCallback(() => {
    if (!nudge) return;
    safeHaptics('selection');
    router.push(
      nudge.kind === 'pick-language'
        ? '/(account)/transcription-language'
        : modelDownloadHref('speech'),
    );
  }, [nudge]);

  if (activeMode !== 'private') return null;

  // Show live background download progress (prioritized over any older error entry) so Home
  // never contradicts an active transfer with "On-device model needed".
  if (activeTransfer) {
    const [modelKey, entry] = activeTransfer;
    const preparing = entry.status === 'preparing';
    const percent = Math.round(entry.progress * 100);
    const modelTitle = LOCAL_MODEL_TITLES[modelKey] ?? 'On-device model';
    return (
      <View
        className="mb-4 gap-3 rounded-xl border border-separator bg-secondarySystemGroupedBackground p-4"
        style={{ borderCurve: 'continuous' }}
        testID="parakeet-download-progress-banner"
      >
        <View className="flex-row items-center gap-3">
          <View className="h-9 w-9 items-center justify-center rounded-lg bg-tertiarySystemFill">
            {preparing ? (
              <ActivityIndicator size="small" color={palette.textSecondary} />
            ) : (
              <SystemIcon name="arrow.down.circle.fill" mdName="Download" size={20} color="brand" />
            )}
          </View>
          <View className="min-w-0 flex-1">
            <Text className="text-[15px] font-semibold text-label">
              {preparing ? `Preparing ${modelTitle}…` : `Downloading ${modelTitle}…`}
            </Text>
            <Text className="mt-0.5 text-[13px] text-secondaryLabel">
              {preparing ? 'Finishing one-time device setup.' : `${percent}% complete`}
            </Text>
          </View>
        </View>
        <View
          accessibilityRole="progressbar"
          accessibilityValue={{ min: 0, max: 100, now: preparing ? 100 : percent }}
          className="h-1.5 overflow-hidden rounded-full bg-surface-tertiary"
        >
          <View
            className="h-full rounded-full bg-primary"
            style={{ width: `${preparing ? 100 : Math.max(percent, 6)}%` }}
          />
        </View>
      </View>
    );
  }

  // Only surface a failed transfer when no covering local model is already installed (e.g. don't
  // nag about a failed large model after the user successfully installed Parakeet 110M / Whisper).
  if (failedTransfer && (!availabilityChecked || nudge?.kind === 'missing-model')) {
    const [modelKey, entry] = failedTransfer;
    const modelTitle = LOCAL_MODEL_TITLES[modelKey] ?? 'On-device model';
    return (
      <View
        className="mb-4 gap-3 rounded-xl border border-separator bg-secondarySystemGroupedBackground p-4"
        style={{ borderCurve: 'continuous' }}
        testID="parakeet-download-progress-banner"
      >
        <View className="flex-row items-start gap-3">
          <View className="h-9 w-9 items-center justify-center rounded-lg bg-tertiarySystemFill">
            <SystemIcon
              name="exclamationmark.triangle.fill"
              mdName="AlertTriangle"
              size={20}
              color="systemRed"
            />
          </View>
          <View className="min-w-0 flex-1">
            <Text className="text-[15px] font-semibold text-label">
              {modelTitle} download failed
            </Text>
            <Text className="mt-0.5 text-[13px] text-secondaryLabel">
              {entry.error || 'Check your connection and try again.'}
            </Text>
          </View>
        </View>
        <View className="flex-row flex-wrap gap-2.5">
          <Pressable
            onPress={() => {
              safeHaptics('selection');
              void startDownload(modelKey);
            }}
            accessibilityRole="button"
            className="h-9 items-center justify-center rounded-lg bg-brand px-3.5"
            style={({ pressed }) => ({ opacity: pressed ? 0.85 : 1, borderCurve: 'continuous' })}
          >
            <Text className="text-[13px] font-semibold text-white">Retry</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              safeHaptics('selection');
              router.push(modelDownloadHref('speech'));
            }}
            accessibilityRole="button"
            className="h-9 items-center justify-center rounded-lg bg-tertiarySystemFill px-3.5"
            style={({ pressed }) => ({ opacity: pressed ? 0.75 : 1, borderCurve: 'continuous' })}
          >
            <Text className="text-[13px] font-medium text-label">Choose model</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              safeHaptics('light');
              resetDownload(modelKey);
            }}
            accessibilityRole="button"
            accessibilityLabel="Dismiss download error"
            className="h-9 items-center justify-center rounded-lg px-2.5"
            style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
          >
            <Text className="text-[13px] font-medium text-secondaryLabel">Dismiss</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  if (!nudge) return null;

  const suggestedLabel = labelForBaseCode(nudge.suggestedLanguageCode);
  const missingModel = nudge.kind === 'missing-model';
  const message =
    nudge.kind === 'pick-language'
      ? suggestedLabel
        ? `Dictating in ${suggestedLabel}? Set your language to unlock a faster on-device model.`
        : 'Pick your language to unlock the faster on-device model.'
      : missingModel
        ? `None of your downloaded models transcribes ${suggestedLabel ?? 'all your languages'}. Download one that does.`
        : `A faster on-device model is available${suggestedLabel ? ` for ${suggestedLabel}` : ''}.`;
  const ctaLabel = nudge.kind === 'pick-language' ? 'Choose Language' : 'Get Model';

  return (
    <View
      className="mb-4 gap-3 rounded-xl border border-separator bg-secondarySystemGroupedBackground p-4"
      style={{ borderCurve: 'continuous' }}
      testID="parakeet-nudge-banner"
    >
      <View className="flex-row items-start gap-3">
        <View className="h-9 w-9 items-center justify-center rounded-lg bg-tertiarySystemFill">
          <SystemIcon name="bolt.fill" mdName="Zap" size={20} color="brand" />
        </View>
        <View className="min-w-0 flex-1 gap-1">
          <Text className="text-[16px] font-semibold text-label">
            {missingModel ? 'On-device model needed' : 'Faster private dictation'}
          </Text>
          <Text className="text-[14px] leading-5 text-secondaryLabel">{message}</Text>
        </View>
      </View>
      <View className="flex-row gap-3">
        <Pressable
          onPress={openCta}
          accessibilityRole="button"
          accessibilityLabel={ctaLabel}
          testID="parakeet-nudge-cta"
          className="h-9 items-center justify-center rounded-lg bg-brand px-4"
          style={({ pressed }) => ({ opacity: pressed ? 0.85 : 1, borderCurve: 'continuous' })}
        >
          <Text className="text-[14px] font-semibold text-white">{ctaLabel}</Text>
        </Pressable>
        {missingModel ? null : (
          <Pressable
            onPress={dismiss}
            accessibilityRole="button"
            accessibilityLabel="Dismiss faster model suggestion"
            testID="parakeet-nudge-dismiss"
            className="h-9 items-center justify-center rounded-lg bg-tertiarySystemFill px-4"
            style={({ pressed }) => ({ opacity: pressed ? 0.75 : 1, borderCurve: 'continuous' })}
          >
            <Text className="text-[14px] font-medium text-label">Dismiss</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}
