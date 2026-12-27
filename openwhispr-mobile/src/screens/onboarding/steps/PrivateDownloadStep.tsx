import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, ActivityIndicator, Pressable } from 'react-native';
import { Text } from '@/components/ui/Text';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useThemePalette } from '@/hooks/useThemePalette';
import { isLocalCleanupModelKey } from '@/lib/localCleanupCatalog';
import { chooseOnboardingMode } from '@/lib/onboardingMode';
import {
  useModelDownloadStore,
  type DownloadableModelKey,
  type LocalModelKey,
} from '@/store/useModelDownloadStore';
import { LocalTranscriptionService } from '@/services/transcription/LocalTranscriptionService';
import { getPreferredTranscriptionLanguages } from '@/lib/transcriptionLanguage';
import { getLocalModelCatalog, type LocalModelCatalogEntry } from '@/lib/localModelCatalog';
import { localModelCoversLanguages } from '@/services/transcription/localEngine';
import { getPrivateModeUnavailableMessage } from '@/lib/privateMode';

function formatModelSize(bytes: number): string {
  return `~${Math.round(bytes / (1024 * 1024))} MB`;
}

export function PrivateDownloadStep() {
  const { goBack, progress: stepProgress } = useOnboardingStep('private-download');
  const { palette } = useThemePalette();
  const downloads = useModelDownloadStore((s) => s.downloads);
  const startDownload = useModelDownloadStore((s) => s.startDownload);
  const cancelDownload = useModelDownloadStore((s) => s.cancelDownload);
  const cancelActiveDownloads = useModelDownloadStore((s) => s.cancelActiveDownloads);
  const resetDownload = useModelDownloadStore((s) => s.reset);

  const available = LocalTranscriptionService.isAvailable();
  const languages = useMemo(() => getPreferredTranscriptionLanguages(), []);
  const [recommended, setRecommended] = useState<LocalModelCatalogEntry | null>(null);
  const startedRef = useRef(false);
  const mountedRef = useRef(true);
  const [discoveryAttempt, setDiscoveryAttempt] = useState(0);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);

  useEffect(() => {
    if (!available) return;
    let cancelled = false;
    setDiscoveryError(null);
    LocalTranscriptionService.getAvailability()
      .then((availability) => {
        if (cancelled) return;
        const catalog = getLocalModelCatalog(languages, availability);
        const model =
          catalog.find(
            (entry) => entry.downloaded && localModelCoversLanguages(entry.key, languages),
          ) ?? catalog[0];
        if (!model) throw new Error('No local model is available for these languages.');
        setRecommended(model);
      })
      .catch(() => {
        if (!cancelled) {
          setDiscoveryError('Could not find a local model. Check your connection and try again.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [available, languages, discoveryAttempt]);

  const modelKey: LocalModelKey | null = recommended?.key ?? null;
  const download = modelKey ? downloads[modelKey] : null;
  const status = download?.status ?? 'idle';
  const progress = download?.progress ?? 0;
  const error = download?.error;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!available || !modelKey || startedRef.current) return;
    startedRef.current = true;
    const needsDownload = !recommended?.downloaded && status === 'idle';
    // Going back to change languages can leave the previous recommendation transferring or errored.
    const liveDownloads = useModelDownloadStore.getState().downloads;
    for (const [key, entry] of Object.entries(liveDownloads)) {
      if (
        key !== modelKey &&
        !isLocalCleanupModelKey(key as DownloadableModelKey) &&
        entry.status === 'error'
      ) {
        resetDownload(key as DownloadableModelKey);
      }
    }
    cancelActiveDownloads(modelKey).then(() => {
      if (needsDownload && mountedRef.current) startDownload(modelKey);
    });
  }, [
    available,
    modelKey,
    recommended?.downloaded,
    status,
    startDownload,
    cancelActiveDownloads,
    resetDownload,
  ]);

  const switchToCloud = useCallback(async (): Promise<void> => {
    await chooseOnboardingMode('cloud', 'private-download');
  }, []);

  const retryDownload = useCallback(() => {
    if (modelKey) startDownload(modelKey);
  }, [modelKey, startDownload]);

  const switchToCloudStop = useCallback(async (): Promise<void> => {
    await switchToCloud();
    // Read fresh store status after awaiting Cloud setup so a newly started download is
    // cancelled and an already completed one is preserved.
    const liveStatus = modelKey
      ? useModelDownloadStore.getState().downloads[modelKey]?.status
      : null;
    if (
      modelKey &&
      (liveStatus === 'downloading' || liveStatus === 'preparing' || liveStatus === 'error')
    ) {
      await cancelDownload(modelKey);
    }
  }, [cancelDownload, modelKey, switchToCloud]);

  if (!available) {
    return (
      <OnboardingShell
        progress={stepProgress}
        onBack={goBack}
        title="Local Mode needs the full app"
        subtitle={getPrivateModeUnavailableMessage()}
        ctaLabel="Use Cloud instead"
        onCta={switchToCloud}
      >
        <View className="flex-1 items-center justify-center">
          <View className="h-28 w-28 items-center justify-center rounded-2xl bg-secondarySystemGroupedBackground">
            <SystemIcon name="lock.slash.fill" mdName="LockOpen" size={48} color="secondaryLabel" />
          </View>
        </View>
      </OnboardingShell>
    );
  }

  if (discoveryError) {
    return (
      <OnboardingShell
        progress={stepProgress}
        onBack={goBack}
        title="Local Mode setup needs another try"
        subtitle={discoveryError}
        ctaLabel="Retry model selection"
        onCta={() => setDiscoveryAttempt((attempt) => attempt + 1)}
        secondaryCtaLabel="Use Cloud instead"
        onSecondaryCta={switchToCloud}
      />
    );
  }

  const done = recommended?.downloaded === true || status === 'completed';
  const preparing = status === 'preparing';
  const transferActive = status === 'downloading' || preparing;
  // Wait until model discovery finishes and transfer has actually started (or completed)
  // so leaving early never unmounts before startDownload runs.
  const canContinue = Boolean(recommended) && (done || transferActive);
  const percent = done ? 100 : Math.round(progress * 100);
  const modelTitle = recommended?.title ?? 'On-device model';
  const modelSize = recommended ? formatModelSize(recommended.sizeBytes) : '';

  return (
    <OnboardingShell
      progress={stepProgress}
      onBack={goBack}
      title="Setting up Local Mode"
      titleAccent="Local Mode"
      subtitle={
        done
          ? 'Your on-device speech model is stored and ready to use offline.'
          : `No need to wait — your ${modelSize || 'on-device'} model downloads while you finish setup and use the app.`
      }
      ctaLabel={done ? 'Continue with Local Mode' : 'Continue while downloading'}
      ctaDisabled={!canContinue}
      onCta={() => chooseOnboardingMode('private', 'private-download')}
      secondaryCtaLabel={done ? 'Use Cloud instead' : 'Switch back to Cloud'}
      onSecondaryCta={switchToCloudStop}
    >
      <View className="flex-1 pt-2">
        <View className="rounded-2xl border border-separator bg-secondarySystemGroupedBackground p-4">
          <View className="flex-row items-center gap-3">
            <View className="h-10 w-10 items-center justify-center rounded-xl bg-primary/10">
              <SystemIcon
                name={done ? 'checkmark' : 'arrow.down'}
                mdName={done ? 'Check' : 'Download'}
                size={18}
                color={done ? 'systemGreen' : 'brand'}
              />
            </View>
            <View className="flex-1">
              <Text className="text-[16px] font-semibold text-label">{modelTitle}</Text>
              <Text className="mt-0.5 text-[13px] text-secondaryLabel">
                {recommended
                  ? `${recommended.languagesNote} · ${modelSize}`
                  : 'Choosing the best model…'}
              </Text>
            </View>
            {done ? (
              <View className="rounded-md bg-systemGreen/15 px-2 py-0.5">
                <Text className="text-[11px] font-semibold text-systemGreen">Ready</Text>
              </View>
            ) : !preparing ? (
              <Text className="text-[13px] font-semibold text-primary">{percent}%</Text>
            ) : null}
          </View>

          <View
            accessibilityRole="progressbar"
            accessibilityLabel="Model download progress"
            accessibilityValue={{ min: 0, max: 100, now: percent }}
            className="mt-4 h-2 overflow-hidden rounded-full bg-surface-tertiary"
          >
            <View
              className={`h-full rounded-full ${
                done ? 'bg-systemGreen' : status === 'error' ? 'bg-systemRed' : 'bg-primary'
              }`}
              style={{ width: `${done || preparing ? 100 : Math.max(percent, 6)}%` }}
            />
          </View>
          <View className="mt-2.5 flex-row items-center justify-between">
            {preparing ? (
              <View className="flex-row items-center gap-1.5">
                <ActivityIndicator size="small" color={palette.textSecondary} />
                <Text className="text-[12px] text-secondaryLabel">
                  Preparing model for your device… (one time)
                </Text>
              </View>
            ) : (
              <Text className="text-[12px] text-secondaryLabel">
                {done
                  ? 'Downloaded · stored on device'
                  : status === 'error'
                    ? 'Download paused'
                    : 'Downloading in background…'}
              </Text>
            )}
          </View>

          {status === 'error' && error ? (
            <Text accessibilityRole="alert" className="mt-2 text-[12px] text-systemRed">
              {error}
            </Text>
          ) : null}
          {status === 'error' ? (
            <Pressable
              onPress={retryDownload}
              hitSlop={8}
              accessibilityRole="button"
              style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
              className="mt-1.5 self-start"
            >
              <Text className="text-[13px] font-semibold text-primary">Try again</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </OnboardingShell>
  );
}
