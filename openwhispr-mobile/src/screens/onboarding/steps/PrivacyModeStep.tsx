import { useCallback, useEffect, useMemo, useState, type ReactElement, type ReactNode } from 'react';
import { Platform, Pressable, ScrollView, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import {
  formatLanguageSummary,
  LanguagesSheet,
  normalizeLanguageCodes,
} from '@/components/onboarding/LanguagesSheet';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { OpenWhisprMark } from '@/components/ui/OpenWhisprMark';
import { BRAND } from '@/config/colors';
import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { detectPreferredLanguages } from '@/lib/deviceLanguages';
import {
  canRunLocalReasoning,
  getLocalReasoningReadiness,
} from '@/lib/localReasoning';
import { chooseOnboardingMode, saveOnboardingConfig } from '@/lib/onboardingMode';
import { useConfigStore } from '@/store/useConfigStore';
import { useModelDownloadStore } from '@/store/useModelDownloadStore';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import type { InferenceMode, LocalReasoningReadiness } from '@/types';

type ModeChoice = 'cloud' | 'private';

type CleanupLine = { included: boolean; text: string };

function privateCleanupLine(
  readiness: LocalReasoningReadiness | null,
  cleanup: InferenceMode | undefined,
): CleanupLine | null {
  if (cleanup === 'providers') {
    return { included: true, text: 'Cleanup with your saved provider' };
  }
  if (Platform.OS !== 'ios') {
    return { included: false, text: 'Raw on-device transcription (optional cleanup in Settings)' };
  }
  if (canRunLocalReasoning(readiness)) {
    return { included: true, text: 'On-device cleanup with Apple Intelligence' };
  }
  if (readiness?.status === 'unsupportedDevice' || readiness?.status === 'unsupportedOS') {
    return { included: false, text: 'Basic on-device transcription on this iPhone' };
  }
  return null;
}

export function PrivacyModeStep(): ReactElement {
  const { goBack, progress } = useOnboardingStep('privacy-mode');
  const selectedMode = useOnboardingStore((state) => state.selectedMode);
  const cancelActiveDownloads = useModelDownloadStore((state) => state.cancelActiveDownloads);
  const savedLanguages = useConfigStore((state) => state.config?.languages);
  const savedCleanup = useConfigStore((state) => state.config?.inference?.cleanup?.mode);

  const detectedCodes = useMemo(detectPreferredLanguages, []);
  const [languages, setLanguages] = useState<string[]>(() =>
    normalizeLanguageCodes(
      savedLanguages && savedLanguages.length > 0 ? savedLanguages : detectedCodes,
    ),
  );
  const [langSheetVisible, setLangSheetVisible] = useState(false);

  // Revisiting the step keeps the earlier Local choice; otherwise Cloud is the default.
  const [choice, setChoice] = useState<ModeChoice>(
    selectedMode === 'private' ? 'private' : 'cloud',
  );
  const [readiness, setReadiness] = useState<LocalReasoningReadiness | null>(null);
  useEffect(() => {
    let cancelled = false;
    getLocalReasoningReadiness().then((result) => {
      if (!cancelled) setReadiness(result);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const cleanupLine = privateCleanupLine(readiness, savedCleanup);
  const languageSummary = useMemo(() => formatLanguageSummary(languages), [languages]);

  const toggleLanguage = useCallback((code: string) => {
    setLanguages((prev) => {
      if (prev.includes(code)) {
        return prev.length > 1 ? prev.filter((c) => c !== code) : prev;
      }
      return [...prev, code];
    });
  }, []);

  const handleContinue = async (): Promise<void> => {
    await saveOnboardingConfig({ languages });
    if (choice === 'private') {
      await chooseOnboardingMode('private', 'privacy-mode');
      return;
    }
    const choseLocalEarlier = selectedMode === 'private';
    await chooseOnboardingMode('cloud', 'privacy-mode');
    // Back from the download step leaves its model transferring; Cloud has no use for it. Without
    // an earlier Local choice, a running download was started from Settings and isn't ours to stop.
    if (choseLocalEarlier) await cancelActiveDownloads();
  };

  return (
    <>
      <OnboardingShell
        progress={progress}
        onBack={goBack}
        title="How should we transcribe?"
        titleAccent="transcribe"
        subtitle="Your voice stays yours. You can switch modes anytime in Settings."
        ctaLabel={choice === 'cloud' ? 'Continue with Cloud' : 'Continue with Local Mode'}
        onCta={handleContinue}
      >
        <ScrollView
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ gap: 12, paddingTop: 4, paddingBottom: 8 }}
        >
          <ModeCard
            title="OpenWhispr Cloud"
            badge="Recommended"
            icon={<OpenWhisprMark size={20} color={BRAND} />}
            selected={choice === 'cloud'}
            onSelect={() => setChoice('cloud')}
          >
            <Bullet text="Zero setup · Fastest & highest accuracy" />
            <Bullet text="Full AI cleanup, formatting & voice assistant" />
          </ModeCard>

          <ModeCard
            title="Local Mode"
            icon={<SystemIcon name="lock.fill" mdName="Lock" size={18} color="brand" />}
            selected={choice === 'private'}
            onSelect={() => setChoice('private')}
          >
            <Bullet text="100% on-device & works offline" />
            {cleanupLine ? <Bullet {...cleanupLine} /> : null}
            <Text className="mt-2 text-[12px] text-tertiaryLabel">
              One-time download (~140–606 MB) · runs in background
            </Text>
          </ModeCard>

          {/* Inline detected languages chip — removes a separate mandatory screen */}
          <View className="flex-row items-center justify-between rounded-xl border border-separator bg-secondarySystemGroupedBackground px-4 py-3">
            <View className="mr-3 flex-1 flex-row items-center gap-2.5">
              <SystemIcon name="globe" mdName="Globe" size={18} color="brand" />
              <View className="flex-1">
                <Text className="text-[11px] font-semibold uppercase tracking-wider text-tertiaryLabel">
                  Detected languages
                </Text>
                <Text numberOfLines={1} className="mt-0.5 text-[14px] font-medium text-label">
                  {languageSummary}
                </Text>
              </View>
            </View>
            <Pressable
              onPress={() => setLangSheetVisible(true)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Edit spoken languages"
              className="rounded-lg bg-primary/10 px-3 py-1.5 active:opacity-70"
            >
              <Text className="text-[13px] font-semibold text-primary">Edit</Text>
            </Pressable>
          </View>
        </ScrollView>
      </OnboardingShell>

      <LanguagesSheet
        visible={langSheetVisible}
        selectedCodes={languages}
        onToggle={toggleLanguage}
        onClose={() => setLangSheetVisible(false)}
      />
    </>
  );
}

function Bullet({ text, included = true }: { text: string; included?: boolean }): ReactElement {
  return (
    <View className="mt-1.5 flex-row items-center gap-1.5">
      <SystemIcon
        name={included ? 'checkmark' : 'minus'}
        mdName={included ? 'Check' : 'Minus'}
        size={13}
        color={included ? 'systemGreen' : 'tertiaryLabel'}
      />
      <Text className="flex-1 text-[13px] leading-[18px] text-secondaryLabel">{text}</Text>
    </View>
  );
}

function ModeCard({
  title,
  badge,
  icon,
  selected,
  onSelect,
  children,
}: {
  title: string;
  badge?: string;
  icon: ReactNode;
  selected: boolean;
  onSelect: () => void;
  children: ReactNode;
}): ReactElement {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={title}
      accessibilityState={{ selected }}
      onPress={onSelect}
      className={`flex-row items-start gap-3 rounded-2xl border bg-secondarySystemGroupedBackground px-4 py-4 ${
        selected ? 'border-primary' : 'border-separator'
      }`}
    >
      <View className="mt-0.5 h-8 w-8 items-center justify-center">{icon}</View>
      <View className="flex-1">
        <View className="flex-row flex-wrap items-center gap-2">
          <Text className="text-[16px] font-semibold text-label">{title}</Text>
          {badge ? (
            <View className="rounded-full bg-primary/10 px-2 py-0.5">
              <Text className="text-[11px] font-semibold text-primary">{badge}</Text>
            </View>
          ) : null}
        </View>
        {children}
      </View>
      <SystemIcon
        name={selected ? 'checkmark.circle.fill' : 'circle'}
        mdName={selected ? 'CheckCircle2' : 'Circle'}
        size={22}
        color={selected ? 'brand' : 'tertiaryLabel'}
      />
    </Pressable>
  );
}
