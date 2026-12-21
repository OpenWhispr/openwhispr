import { useEffect, useState, useCallback } from 'react';
import { ActivityIndicator, Pressable, View } from 'react-native';
import { router } from 'expo-router';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { iosColor } from '@/config/colors';
import { useConfigStore } from '@/store/useConfigStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import {
  useModelDownloadStore,
  type DownloadableModelKey,
  type ModelDownloadEntry,
} from '@/store/useModelDownloadStore';
import { LocalTranscriptionService } from '@/services/transcription/LocalTranscriptionService';
import { getPreferredTranscriptionLanguages } from '@/lib/transcriptionLanguage';
import { detectPreferredLanguages } from '@/lib/deviceLanguages';
import { isLocalCleanupModelKey } from '@/lib/localCleanupCatalog';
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
 * one-time, or "download a model" while nothing downloaded covers the languages. Decision logic lives in lib/parakeetNudges; this component owns dismissal writes
 * and navigation.
 */
export function ParakeetNudgeBanner() {
  const config = useConfigStore((s) => s.config);
  const updateConfig = useConfigStore((s) => s.updateConfig);
  const activeMode = useProcessingModeStore((s) => s.activeMode);
  const downloads = useModelDownloadStore((s) => s.downloads);
  const startDownload = useModelDownloadStore((s) => s.startDownload);
  const downloadCompletedCount = useModelDownloadStore((s) => s.completedCount);
  const [nudge, setNudge] = useState<ParakeetNudge | null>(null);

  const activeSpeechDownload = (
    Object.entries(downloads) as [DownloadableModelKey, ModelDownloadEntry][]
  ).find(
    ([key, entry]) =>
      !isLocalCleanupModelKey(key) &&
      (entry.status === 'downloading' || entry.status === 'preparing' || entry.status === 'error'),
  );

  useEffect(() => {
    if (!config) {
      setNudge(null);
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
      })
      .catch(() => {
        if (!cancelled) setNudge(null);
      });
    return () => {
      cancelled = true;
    };
  }, [config, activeMode, downloadCompletedCount]);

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

  // Show live background download progress (or retryable failure) instead of contradicting it
  // with "On-device model needed" while a Local Mode model is transferring.
  if (activeSpeechDownload) {
    const [modelKey, entry] = activeSpeechDownload;
    const preparing = entry.status === 'preparing';
    const failed = entry.status === 'error';
    const percent = Math.round(entry.progress * 100);
    return (
      <View
        className="mb-4 gap-3 rounded-xl border border-separator bg-secondarySystemGroupedBackground p-4"
        style={{ borderCurve: 'continuous' }}
        testID="parakeet-download-progress-banner"
      >
        <View className="flex-row items-center gap-3">
          <View className="h-9 w-9 items-center justify-center rounded-lg bg-tertiarySystemFill">
            {preparing ? (
              <ActivityIndicator size="small" color={iosColor('secondaryLabel')} />
            ) : (
              <SystemIcon
                name={failed ? 'exclamationmark.triangle.fill' : 'arrow.down.circle.fill'}
                mdName={failed ? 'AlertTriangle' : 'Download'}
                size={20}
                color={failed ? 'systemRed' : 'brand'}
              />
            )}
          </View>
          <View className="min-w-0 flex-1">
            <Text className="text-[15px] font-semibold text-label">
              {failed
                ? 'On-device model download failed'
                : preparing
                  ? 'Preparing on-device model…'
                  : 'Downloading on-device model…'}
            </Text>
            <Text className="mt-0.5 text-[13px] text-secondaryLabel">
              {failed
                ? entry.error || 'Check your connection and try again.'
                : preparing
                  ? 'Finishing one-time device setup.'
                  : `${percent}% complete`}
            </Text>
          </View>
          {failed ? (
            <Pressable
              onPress={() => {
                safeHaptics('selection');
                void startDownload(modelKey);
              }}
              accessibilityRole="button"
              className="rounded-lg bg-primary/10 px-3 py-1.5 active:opacity-70"
            >
              <Text className="text-[13px] font-semibold text-primary">Retry</Text>
            </Pressable>
          ) : null}
        </View>
        {!failed ? (
          <View
            accessibilityRole="progressbar"
            accessibilityValue={{ min: 0, max: 100, now: preparing ? 100 : percent }}
            className="h-1.5 overflow-hidden rounded-full bg-quaternarySystemFill"
          >
            <View
              className="h-full rounded-full bg-primary"
              style={{ width: `${preparing ? 100 : Math.max(percent, 6)}%` }}
            />
          </View>
        ) : null}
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
