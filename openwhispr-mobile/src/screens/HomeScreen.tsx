import { getTranscriptionProvider } from '@/lib/inferenceRouting';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Pressable,
  ScrollView,
  ActivityIndicator,
  Alert,
  Platform,
  StyleSheet,
} from 'react-native';
import { Text } from '@/components/ui/Text';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, {
  FadeInDown,
  FadeOutDown,
  useSharedValue,
  useAnimatedStyle,
  withRepeat,
  withSequence,
  withTiming,
  cancelAnimation,
} from 'react-native-reanimated';
import { router, useLocalSearchParams } from 'expo-router';
import { useIsFocused } from 'expo-router/react-navigation';
import * as Clipboard from 'expo-clipboard';
import { useAudioRecording } from '@/hooks/useAudioRecording';
import { useAudioWaveform } from '@/hooks/useAudioWaveform';
import { useFileUpload } from '@/hooks/useFileUpload';
import { useUsageLimitRecovery } from '@/hooks/useUsageLimitRecovery';
import { useTranscriptStore } from '@/store/useTranscriptStore';
import { useNotesStore } from '@/store/useNotesStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { useModelDownloadStore } from '@/store/useModelDownloadStore';
import { useUsageStore } from '@/store/useUsageStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useAuthStore } from '@/store/useAuthStore';
import { useHandoffStore } from '@/store/useHandoffStore';
import { useAppInit } from '@/hooks/useAppInit';
import { useAppReviewPrompt } from '@/hooks/useAppReviewPrompt';
import { TranscriptionService } from '@/services/transcription/TranscriptionService';
import { prewarmLocalCleanup } from '@/lib/prewarmLocalCleanup';
import { getPrivateModeReadiness, promptLocalModelFallback } from '@/lib/privateMode';
import { getPreferredTranscriptionLanguage } from '@/lib/transcriptionLanguage';
import { accountRequiredForCloud, showAccountRequiredAlert } from '@/lib/accountAccess';
import { isMicPermissionError, isNoSpeechError, showMicPermissionAlert } from '@/lib/permissions';
import { isCaptureLeaseHeld } from '@/lib/captureLease';
import { MEETING_RECORDING_REFUSAL } from '@/lib/meetingRecordingRefusal';
import { safeHaptics } from '@/lib/utils';
import { deriveLocalTitle } from '@/utils/generateTitle';
import { groupByDay } from '@/lib/groupByDay';
import { transcriptMeta } from '@/lib/transcriptMeta';
import { BRAND } from '@/config/colors';
import { useThemePalette } from '@/hooks/useThemePalette';
import { ProcessingWaveform } from '@/components/features/WaveformVisualizer';
import { AppGroupStorage, APP_GROUP_KEYS } from '../../modules/app-group-storage/src';
import { TranscriptModal } from '@/components/features/TranscriptModal';
import {
  KeyboardSetupCard,
  hasOpenWhisprKeyboard,
  useKeyboardInstalled,
} from '@/components/features/KeyboardSetupCard';
import { RecordingOverlay } from '@/components/features/RecordingOverlay';
import { ParakeetNudgeBanner } from '@/components/features/ParakeetNudgeBanner';
import { KeyboardFullAccessBanner } from '@/components/features/KeyboardFullAccessBanner';
import { KeyboardHandoffReturnView } from '@/components/features/KeyboardHandoffReturnView';
import { returnToHost, selectHandoffView } from '@/lib/handoffReturn';
import { HardwareKeyboardNudgeBanner } from '@/components/features/HardwareKeyboardNudgeBanner';
import { GitHubStarNudgeBanner } from '@/components/features/GitHubStarNudgeBanner';
import { WrappedBanner } from '@/components/features/wrapped/WrappedBanner';
import { WrappedModal } from '@/components/features/wrapped/WrappedModal';
import { isWrapped2026Active } from '@/components/features/wrapped/wrappedSlides';
import { DictationAnalyticsCarousel } from '@/components/features/DictationAnalyticsCarousel';
import { SwipeableCard } from '@/components/ui/SwipeableCard';
import { Glass } from '@/components/ui/Glass';
import { SystemIcon, type LucideIconName } from '@/components/ui/SystemIcon';
import { DictationModeControl } from '@/components/ui/DictationModeControl';
import { UsageLimitBanner } from '@/components/ui/UsageMeter';
import { GradientGlassSurface } from '@/components/ui/GradientGlassSurface';
import { Transcript } from '@/types';
import { useSuperwallGate } from '@/hooks/useSuperwallGate';
import { buildUsageGateParams, SUPERWALL_PLACEMENTS } from '@/lib/superwall';
import { ProAccessConfirmation } from '@/components/billing/ProAccessConfirmation';
import { readableColumn } from '@/components/ui/readableColumn';
import { CARD_RADIUS, CARD_SHADOW } from '@/components/ui/cardShadow';

function HandoffPhoneIllustration({ transcribing }: { transcribing: boolean }) {
  const { palette } = useThemePalette();
  const pulse = useSharedValue(0);

  useEffect(() => {
    pulse.value = withRepeat(
      withSequence(withTiming(1, { duration: 1300 }), withTiming(0, { duration: 200 })),
      -1,
      false,
    );
    return () => cancelAnimation(pulse);
  }, [pulse]);

  const pulseStyle = useAnimatedStyle(() => ({
    opacity: 0.18 + pulse.value * 0.42,
    transform: [{ scale: 0.4 + pulse.value * 0.9 }],
  }));

  return (
    <View
      style={[
        handoffStyles.phoneFrame,
        { borderColor: palette.borderDefault, backgroundColor: palette.surfaceTertiary },
      ]}
    >
      <View style={handoffStyles.phoneInner}>
        <View style={handoffStyles.waveformWrapper}>
          <ProcessingWaveform color={palette.textPrimary} size={44} />
          <Text style={[handoffStyles.illustrationCaption, { color: palette.textPrimary }]}>
            {transcribing ? 'Transcribing' : 'Listening'}
          </Text>
          <Text style={[handoffStyles.illustrationSubcaption, { color: palette.textTertiary }]}>
            iPhone Microphone
          </Text>
        </View>

        <View style={handoffStyles.homeIndicatorRow}>
          <View style={[handoffStyles.homeIndicator, { backgroundColor: palette.textPrimary }]} />
          <Animated.View
            style={[handoffStyles.pulseCircle, { backgroundColor: palette.brandText }, pulseStyle]}
          />
        </View>
      </View>
    </View>
  );
}

const HISTORY_PAGE_SIZE = 30;

type ModeToast = {
  text: string;
  name: string;
  mdName: LucideIconName;
  color: string;
};

export default function HomeScreen() {
  useAppInit();
  const { palette, isDark } = useThemePalette();
  const params = useLocalSearchParams<{ proCompletion?: string }>();
  const proCompletion =
    params.proCompletion === 'purchased' || params.proCompletion === 'restored'
      ? params.proCompletion
      : null;
  const consumeProCompletion = useCallback((): void => {
    router.setParams({ proCompletion: undefined });
  }, []);
  const insets = useSafeAreaInsets();
  const [selectedTranscript, setSelectedTranscript] = useState<Transcript | null>(null);
  const [modalVisible, setModalVisible] = useState(false);
  const pendingNoteIdRef = useRef<number | null>(null);
  const savingNoteRef = useRef(false);
  const [visibleHistoryCount, setVisibleHistoryCount] = useState(HISTORY_PAGE_SIZE);
  const [showCopiedToast, setShowCopiedToast] = useState(false);
  const [modeToast, setModeToast] = useState<ModeToast | null>(null);
  const modeToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isKeyboardHandoffSession = useHandoffStore((s) => s.isActive);
  const isCheckingInitialUrl = useHandoffStore((s) => s.isCheckingInitialUrl);
  const handoffNoSpeech = useHandoffStore((s) => s.noSpeechDetected);
  const handoffTranscribing = useHandoffStore((s) => s.isTranscribing);
  const handoffReturnState = useHandoffStore((s) => s.returnState);
  const handoffReturnHostName = useHandoffStore((s) => s.returnHostName);
  const { register: registerSuperwallGate, state: paywallState } = useSuperwallGate();
  const transcripts = useTranscriptStore((state) => state.transcripts);
  const transcriptsPending = useTranscriptStore((state) => state.isLoaded === false);
  const deleteTranscript = useTranscriptStore((state) => state.deleteTranscript);
  const retryTranscript = useTranscriptStore((state) => state.retryTranscript);
  const activeMode = useProcessingModeStore((state) => state.activeMode);
  const downloadCompletedCount = useModelDownloadStore((state) => state.completedCount);
  const user = useAuthStore((state) => state.user);
  const usage = useUsageStore((state) => state.usage);
  const loadUsage = useUsageStore((state) => state.load);
  const [localModelStatus, setLocalModelStatus] = useState<
    'checking' | 'missing' | 'ready' | 'unavailable'
  >('checking');
  const [retryingTranscriptIds, setRetryingTranscriptIds] = useState<Record<string, boolean>>({});
  const isPrivateMode = activeMode === 'private';
  const keyboardInstalled = useKeyboardInstalled();
  const dictatesInApp = !hasOpenWhisprKeyboard();
  const [inAppDictationBusy, setInAppDictationBusy] = useState(false);
  const showWrappedBanner = useConfigStore((state) =>
    Boolean(state.config && !state.config.wrapped2026BannerDismissedAt && isWrapped2026Active()),
  );
  const updateConfig = useConfigStore((state) => state.updateConfig);
  const [wrappedModalVisible, setWrappedModalVisible] = useState(false);
  const { handleUsageLimitReached, isRecoveringUsageLimit } = useUsageLimitRecovery();

  const dismissWrappedBanner = useCallback(() => {
    updateConfig({ wrapped2026BannerDismissedAt: new Date().toISOString() }).catch(() => undefined);
  }, [updateConfig]);

  useEffect(() => {
    if (isKeyboardHandoffSession) setWrappedModalVisible(false);
  }, [isKeyboardHandoffSession]);

  const showCopied = useCallback(() => {
    setShowCopiedToast(true);
    setTimeout(() => setShowCopiedToast(false), 2500);
  }, []);

  const showModeToast = useCallback((toast: ModeToast) => {
    setModeToast(toast);
    if (modeToastTimer.current) clearTimeout(modeToastTimer.current);
    modeToastTimer.current = setTimeout(() => setModeToast(null), 2000);
  }, []);

  useEffect(() => {
    return () => {
      if (modeToastTimer.current) clearTimeout(modeToastTimer.current);
    };
  }, []);

  const { isProcessing: isFileProcessing, pickAndTranscribeFile } = useFileUpload({
    onComplete: (text) => {
      Clipboard.setStringAsync(text);
      showCopied();
      if (useProcessingModeStore.getState().activeMode === 'cloud') {
        useUsageStore.getState().load(true);
      }
    },
    onError: (error) => Alert.alert('Error', error.message),
    onLocalModelMissing: (retryWithCloud) => promptLocalModelFallback(retryWithCloud),
    onUsageLimitReached: handleUsageLimitReached,
  });

  const refreshLocalModelStatus = useCallback(async () => {
    try {
      setLocalModelStatus((current) => (current === 'ready' ? current : 'checking'));
      const readiness = await getPrivateModeReadiness();
      setLocalModelStatus(readiness.status);
    } catch (error) {
      console.error('Failed to check local model status:', error);
      setLocalModelStatus('missing');
    }
  }, []);

  useEffect(() => {
    refreshLocalModelStatus();
  }, [refreshLocalModelStatus]);

  useEffect(() => {
    if (user) loadUsage();
  }, [user, loadUsage]);

  useEffect(() => {
    if (downloadCompletedCount > 0) {
      refreshLocalModelStatus();
    }
  }, [downloadCompletedCount, refreshLocalModelStatus]);

  useEffect(() => {
    if (activeMode !== 'private' || localModelStatus !== 'ready') return;
    TranscriptionService.prepareLocal(getPreferredTranscriptionLanguage()).catch((error) => {
      if (__DEV__) {
        console.warn('[home] local model warm-up failed', error);
      }
    });
  }, [activeMode, localModelStatus]);

  useEffect(() => {
    if (
      activeMode !== 'private' ||
      localModelStatus !== 'ready' ||
      isKeyboardHandoffSession ||
      !dictatesInApp
    ) {
      return;
    }
    prewarmLocalCleanup({ context: 'recording' }).catch(() => undefined);
  }, [activeMode, localModelStatus, isKeyboardHandoffSession, dictatesInApp]);

  const handleCancelHandoffRecording = () => {
    if (handoffTranscribing) return;
    safeHaptics('light');
    AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_CANCEL_REQUESTED, '1');
    AppGroupStorage.stopNativeRecording();
  };

  const handleBackToHost = () => {
    safeHaptics('light');
    void returnToHost(() => AppGroupStorage.openHostApp());
  };

  const handleFileUpload = async () => {
    // Before the file picker opens, so the rating prompt never covers it or an upload error.
    skipReviewThisVisit();
    const uploadProvider = getTranscriptionProvider('upload');
    if (uploadProvider === 'cloud' && accountRequiredForCloud(user)) {
      showAccountRequiredAlert('audio uploads');
      return;
    }
    const beginUpload = async () => {
      await pickAndTranscribeFile();
    };

    try {
      if (uploadProvider === 'cloud' && user) {
        await registerSuperwallGate({
          placement: SUPERWALL_PLACEMENTS.audioUploadStart,
          params: usage ? buildUsageGateParams(usage) : undefined,
          requiresAccount: false,
          feature: () => {
            beginUpload().catch(() => {});
          },
        });
        return;
      }

      await beginUpload();
    } catch (error) {
      console.error('File upload error:', error);
    }
  };

  const handleDictationModeChange = (enabled: boolean) => {
    showModeToast({
      name: 'power',
      mdName: 'Power',
      color: enabled ? 'brand' : 'tertiaryLabel',
      text: enabled
        ? 'Dictation mode on · mic stays ready for faster keyboard dictation'
        : 'Dictation mode off · mic warm-up is disabled',
    });
  };

  const handleUsageWarningPress = useCallback(() => {
    registerSuperwallGate({
      placement: SUPERWALL_PLACEMENTS.cloudUsageWarningTapped,
      params: usage ? buildUsageGateParams(usage) : undefined,
    }).catch(() => {});
  }, [registerSuperwallGate, usage]);

  const copyToClipboard = async (text: string) => {
    await Clipboard.setStringAsync(text);
    safeHaptics('success');
    showCopied();
  };

  const openTranscriptModal = (transcript: Transcript) => {
    savingNoteRef.current = false;
    pendingNoteIdRef.current = null;
    setSelectedTranscript(transcript);
    setModalVisible(true);
  };

  const closeTranscriptModal = () => {
    setModalVisible(false);
    if (Platform.OS !== 'ios') {
      setSelectedTranscript(null);
    }
  };

  // iOS drops router.push calls made while a pageSheet Modal is still animating out;
  // defer navigation and transcript teardown until onDismiss fires.
  const handleTranscriptModalDismiss = useCallback(() => {
    setSelectedTranscript(null);
    savingNoteRef.current = false;
    const noteId = pendingNoteIdRef.current;
    pendingNoteIdRef.current = null;
    if (noteId !== null) {
      router.push(`/(tabs)/(notes)/${noteId}`, { withAnchor: true });
    }
  }, []);

  const handleSaveTranscriptAsNote = useCallback((text: string) => {
    if (savingNoteRef.current) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    savingNoteRef.current = true;
    try {
      const { createNote, getPrivateNoteFolderId } = useNotesStore.getState();
      const title = deriveLocalTitle(trimmed) || 'Untitled';
      const note = createNote(title, trimmed, getPrivateNoteFolderId());
      safeHaptics('success');
      if (Platform.OS === 'ios') {
        pendingNoteIdRef.current = note.id;
        setModalVisible(false);
      } else {
        setModalVisible(false);
        setSelectedTranscript(null);
        router.push(`/(tabs)/(notes)/${note.id}`, { withAnchor: true });
      }
    } catch {
      savingNoteRef.current = false;
      Alert.alert('Error', 'Could not save this transcript as a note.');
    }
  }, []);

  const handleDeleteTranscript = async (id: string) => {
    try {
      await deleteTranscript(id);
    } catch {
      Alert.alert('Error', 'Failed to delete transcript');
    }
  };

  const handleRetryTranscript = async (id: string) => {
    if (retryingTranscriptIds[id]) return;
    if (
      transcripts.find((transcript) => transcript.id === id)?.provider === 'cloud' &&
      accountRequiredForCloud(user)
    ) {
      showAccountRequiredAlert('retrying transcription');
      return;
    }

    setRetryingTranscriptIds((current) => ({ ...current, [id]: true }));
    try {
      await retryTranscript(id);
      safeHaptics('success');
    } catch (error) {
      Alert.alert(
        'Retry failed',
        error instanceof Error ? error.message : 'Could not retry this transcription.',
      );
    } finally {
      setRetryingTranscriptIds((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
    }
  };

  useEffect(() => {
    if (transcripts.length <= HISTORY_PAGE_SIZE) {
      setVisibleHistoryCount(HISTORY_PAGE_SIZE);
    }
  }, [transcripts.length]);

  const uploadDisabled = isFileProcessing || isRecoveringUsageLimit || inAppDictationBusy;
  const isFocused = useIsFocused();
  const { hideStarCard, skipVisit: skipReviewThisVisit } = useAppReviewPrompt({
    busy:
      !isFocused ||
      isCheckingInitialUrl ||
      transcriptsPending ||
      modalVisible ||
      wrappedModalVisible ||
      proCompletion !== null,
    interrupted:
      isKeyboardHandoffSession ||
      paywallState.status === 'presented' ||
      uploadDisabled ||
      Object.keys(retryingTranscriptIds).length > 0,
  });
  const sortedTranscripts = useMemo(
    () => [...transcripts].sort((a, b) => b.createdAt - a.createdAt),
    [transcripts],
  );
  const recentTranscripts = useMemo(
    () => sortedTranscripts.slice(0, visibleHistoryCount),
    [sortedTranscripts, visibleHistoryCount],
  );
  const remainingHistoryCount = Math.max(0, sortedTranscripts.length - recentTranscripts.length);
  const historyGroups = useMemo(
    () => groupByDay(recentTranscripts, (transcript) => transcript.createdAt),
    [recentTranscripts],
  );

  if (isCheckingInitialUrl) {
    return <View className="flex-1 bg-systemBackground" />;
  }

  if (isKeyboardHandoffSession) {
    const handoffView = selectHandoffView({
      noSpeech: handoffNoSpeech,
      transcribing: handoffTranscribing,
      returnState: handoffReturnState,
      returnHostName: handoffReturnHostName,
    });

    if (handoffView === 'returning' || handoffView === 'back_to_host') {
      return (
        <KeyboardHandoffReturnView
          mode={handoffView}
          hostName={handoffReturnHostName}
          onCancel={handleCancelHandoffRecording}
          onBackToHost={handleBackToHost}
        />
      );
    }

    if (handoffView === 'no_speech') {
      return (
        <View className="flex-1 bg-systemBackground items-center justify-center px-10">
          <SystemIcon name="mic.slash.fill" mdName="MicOff" size={48} color="tertiaryLabel" />
          <Text
            accessibilityRole="header"
            className="mt-5 text-2xl font-semibold text-label text-center"
          >
            We didn&apos;t catch that
          </Text>
          <Text className="mt-2 text-base text-secondaryLabel text-center">
            Try again and speak a little louder
          </Text>
        </View>
      );
    }

    const transcribing = handoffTranscribing;

    return (
      <View className="flex-1 bg-systemBackground" style={{ paddingTop: insets.top + 8 }}>
        <View className="flex-row justify-end px-5" style={readableColumn}>
          <Pressable
            onPress={handleCancelHandoffRecording}
            disabled={transcribing}
            hitSlop={8}
            className="w-9 h-9 rounded-full items-center justify-center bg-secondarySystemBackground active:opacity-70"
            accessibilityLabel="Cancel and discard"
          >
            <SystemIcon name="xmark" mdName="X" size={13} color="secondaryLabel" />
          </Pressable>
        </View>

        <View className="items-center px-8 mt-4">
          <Text
            accessibilityRole="header"
            className="text-[32px] font-bold text-label leading-[38px] text-center"
          >
            {transcribing ? 'Almost done…' : 'Swipe back to your app'}
          </Text>
          <Text className="mt-2 text-[15px] text-secondaryLabel leading-6 text-center">
            iOS requires an app switch to activate the microphone.
          </Text>

          <View className="mt-8">
            <HandoffPhoneIllustration transcribing={transcribing} />
          </View>

          <View className="mt-6 flex-row items-center gap-1.5">
            <Text className="text-sm text-tertiaryLabel">
              {transcribing
                ? 'Transcribing your audio'
                : 'Swipe right on the bar at the bottom of your screen'}
            </Text>
            {!transcribing && (
              <SystemIcon name="arrow.right" mdName="ArrowRight" size={12} color="tertiaryLabel" />
            )}
          </View>
        </View>

        <View style={handoffStyles.screenIndicatorRow} pointerEvents="none">
          <View style={[handoffStyles.screenIndicator, { backgroundColor: palette.textPrimary }]} />
        </View>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-systemBackground">
      <ProAccessConfirmation completion={proCompletion} onConsumed={consumeProCompletion} />

      <TranscriptModal
        transcript={selectedTranscript}
        visible={modalVisible}
        onClose={closeTranscriptModal}
        onDismiss={handleTranscriptModalDismiss}
        onSaveAsNote={handleSaveTranscriptAsNote}
      />

      <WrappedModal visible={wrappedModalVisible} onClose={() => setWrappedModalVisible(false)} />

      <View className="px-4" style={[readableColumn, { paddingTop: insets.top + 8 }]}>
        <View className="min-h-[44px] flex-row items-center justify-between">
          {/* Private mode is a setting, not a quick switch: Home only shows it's on. */}
          {isPrivateMode ? (
            <Pressable
              onPress={() => router.push('/(account)/ai-models')}
              accessibilityRole="button"
              accessibilityLabel="Local Mode is on"
              accessibilityHint="Opens AI Models."
              className="h-9 flex-row items-center gap-1.5 rounded-full border border-brand-border bg-brand-surface px-3 active:opacity-70"
            >
              <SystemIcon name="lock.fill" mdName="Lock" size={12} color="brandText" />
              <Text className="text-xs font-semibold text-brand-text">Local</Text>
            </Pressable>
          ) : (
            <View />
          )}
          <DictationModeControl onModeChange={handleDictationModeChange} />
        </View>
        <KeyboardFullAccessBanner />
        <HardwareKeyboardNudgeBanner />
        {activeMode === 'cloud' ? (
          <UsageLimitBanner usage={usage} onPress={handleUsageWarningPress} />
        ) : null}
        {isPrivateMode ? (
          <View className="mt-3">
            <ParakeetNudgeBanner />
          </View>
        ) : null}
      </View>

      {dictatesInApp ? (
        <InAppDictation
          blocked={isFileProcessing || isRecoveringUsageLimit}
          onBusyChange={setInAppDictationBusy}
          onCopied={showCopied}
          onUsageLimitReached={handleUsageLimitReached}
        />
      ) : null}

      <ScrollView
        className="flex-1"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={[readableColumn, { paddingBottom: insets.bottom + 16 }]}
      >
        {showWrappedBanner ? (
          <WrappedBanner
            onOpen={() => setWrappedModalVisible(true)}
            onDismiss={dismissWrappedBanner}
            paused={wrappedModalVisible}
          />
        ) : null}
        <GitHubStarNudgeBanner
          transcripts={transcripts}
          hidden={showWrappedBanner || transcriptsPending || hideStarCard}
        />
        <DictationAnalyticsCarousel
          transcripts={transcripts}
          dictatesInApp={dictatesInApp}
          hideEmptyState={!keyboardInstalled || transcriptsPending}
        />

        {keyboardInstalled ? (
          <View className="mt-4 items-center gap-2">
            <Pressable
              testID="home-upload-button"
              onPress={handleFileUpload}
              disabled={uploadDisabled}
              accessibilityRole="button"
              accessibilityLabel={isFileProcessing ? 'Transcribing audio' : 'Upload audio'}
              accessibilityState={{ disabled: uploadDisabled, busy: isFileProcessing }}
              style={({ pressed }) => [
                !isDark && CARD_SHADOW,
                { borderCurve: 'continuous', opacity: pressed ? 0.7 : 1 },
              ]}
              className="h-14 w-14 items-center justify-center rounded-full border border-border-default bg-surface-primary"
            >
              {isFileProcessing ? (
                <ActivityIndicator size="small" color={palette.textSecondary} />
              ) : (
                <SystemIcon name="tray.and.arrow.up" mdName="Upload" size={20} color="label" />
              )}
            </Pressable>
            <Text className="text-[13px] font-medium text-secondaryLabel">
              {isFileProcessing ? 'Transcribing…' : 'Upload audio'}
            </Text>
          </View>
        ) : (
          <View className="mx-4 mt-4 gap-3">
            <KeyboardSetupCard />
            <Pressable
              testID="home-upload-button"
              onPress={handleFileUpload}
              disabled={uploadDisabled}
              accessibilityRole="button"
              accessibilityState={{ disabled: uploadDisabled, busy: isFileProcessing }}
              style={({ pressed }) => [
                !isDark && CARD_SHADOW,
                { borderCurve: 'continuous', opacity: pressed ? 0.7 : 1 },
              ]}
              className="flex-row items-center gap-3 rounded-[16px] border border-border-default bg-surface-primary px-3.5 py-3"
            >
              <View
                style={{ borderCurve: 'continuous' }}
                className="h-9 w-9 items-center justify-center rounded-[10px] border border-brand-border bg-brand-surface"
              >
                {isFileProcessing ? (
                  <ActivityIndicator size="small" color={palette.brandSolid} />
                ) : (
                  <SystemIcon name="tray.and.arrow.up" mdName="Upload" size={17} color="brand" />
                )}
              </View>
              <View className="min-w-0 flex-1 gap-px">
                <Text className="text-[15px] font-semibold text-label">
                  {isFileProcessing ? 'Transcribing…' : 'Upload audio'}
                </Text>
                <Text className="text-[13px] text-secondaryLabel">
                  Transcribe a voice memo or recording
                </Text>
              </View>
            </Pressable>
          </View>
        )}

        {historyGroups.length === 0 ? (
          <Text
            testID="home-history-empty"
            className="mt-6 px-8 text-center text-[13px] text-tertiaryLabel"
          >
            Your dictations will show up here.
          </Text>
        ) : (
          <>
            {historyGroups.map((group, groupIndex) => (
              <View key={group.key} testID={`home-history-${group.key}`}>
                <Text
                  accessibilityRole="header"
                  className={`${groupIndex === 0 ? 'mt-6' : 'mt-5'} mb-1.5 px-6 text-[11px] font-semibold uppercase tracking-wider text-secondaryLabel`}
                >
                  {group.label}
                </Text>
                <View
                  className="mx-4 bg-surface-primary"
                  style={[styles.transcriptsCardRadius, !isDark && CARD_SHADOW]}
                >
                  <View
                    style={{ borderCurve: 'continuous' }}
                    className="overflow-hidden rounded-[16px] border border-border-default"
                  >
                    {group.items.map((transcript, i) => (
                      <React.Fragment key={transcript.id}>
                        {i > 0 ? (
                          <View
                            className="ml-4 bg-border-default"
                            style={{ height: StyleSheet.hairlineWidth }}
                          />
                        ) : null}
                        <HistoryRow
                          transcript={transcript}
                          isRetrying={!!retryingTranscriptIds[transcript.id]}
                          onOpen={() => openTranscriptModal(transcript)}
                          onCopy={() => copyToClipboard(transcript.text)}
                          onRetry={() =>
                            handleRetryTranscript(transcript.id).catch(() => undefined)
                          }
                          onDelete={() => handleDeleteTranscript(transcript.id)}
                        />
                      </React.Fragment>
                    ))}
                  </View>
                </View>
              </View>
            ))}
            {remainingHistoryCount > 0 ? (
              <View className="mt-5 items-center px-4">
                <Pressable
                  testID="home-history-load-more"
                  onPress={() => setVisibleHistoryCount((count) => count + HISTORY_PAGE_SIZE)}
                  accessibilityRole="button"
                  accessibilityLabel={`Show older dictations, ${remainingHistoryCount} more`}
                  style={[!isDark && CARD_SHADOW, { borderCurve: 'continuous' }]}
                  className="rounded-full border border-border-default bg-surface-primary px-5 py-2.5 active:opacity-70"
                >
                  <Text className="text-sm font-medium text-link">
                    Show older dictations ({remainingHistoryCount} more)
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </>
        )}
      </ScrollView>

      <HomeToast
        visible={showCopiedToast}
        name="checkmark"
        mdName="Check"
        color="brand"
        text="Copied to clipboard"
        top={insets.top + 56}
      />

      <HomeToast
        visible={!!modeToast}
        name={modeToast?.name ?? 'cloud.fill'}
        mdName={modeToast?.mdName ?? 'Cloud'}
        color={modeToast?.color ?? 'brand'}
        text={modeToast?.text ?? ''}
        top={insets.top + 56}
      />
    </View>
  );
}

/**
 * The record button, for platforms without the OpenWhispr keyboard (see `hasOpenWhisprKeyboard`),
 * where the app is the only place to dictate. The transcript goes to history and the clipboard.
 */
function InAppDictation({
  blocked,
  onBusyChange,
  onCopied,
  onUsageLimitReached,
}: {
  /** Another job (an upload, usage-limit recovery) is running, so a recording can't start. */
  blocked: boolean;
  onBusyChange: (busy: boolean) => void;
  onCopied: () => void;
  onUsageLimitReached: ReturnType<typeof useUsageLimitRecovery>['handleUsageLimitReached'];
}) {
  const { palette } = useThemePalette();
  const insets = useSafeAreaInsets();
  const user = useAuthStore((state) => state.user);
  const usage = useUsageStore((state) => state.usage);
  const { register: registerSuperwallGate } = useSuperwallGate();
  const [recordingDuration, setRecordingDuration] = useState(0);
  const [showNoSpeechToast, setShowNoSpeechToast] = useState(false);

  const {
    isRecording,
    isProcessing,
    isSupported,
    startRecording,
    stopRecording,
    cancelRecording,
    audioRecorder,
  } = useAudioRecording({
    onComplete: (text) => {
      Clipboard.setStringAsync(text);
      onCopied();
      if (useProcessingModeStore.getState().activeMode === 'cloud') {
        useUsageStore.getState().load(true);
      }
    },
    onError: (error) => {
      if (isMicPermissionError(error)) {
        // Only redirect to Settings when the system couldn't show its own prompt: a tap on Deny
        // in the native dialog is feedback enough.
        if (!error.nativePromptShown) {
          showMicPermissionAlert();
        }
        return;
      }
      if (isNoSpeechError(error)) {
        setShowNoSpeechToast(true);
        setTimeout(() => setShowNoSpeechToast(false), 2500);
        return;
      }
      Alert.alert('Error', error.message);
    },
    // A declined cloud retry keeps the recording, which the failed history row holds for a retry.
    onLocalModelMissing: (retryWithCloud) => promptLocalModelFallback(retryWithCloud),
    onUsageLimitReached,
    recordsDictation: true,
  });

  const { currentAmplitude, waveformData } = useAudioWaveform(audioRecorder, isRecording);

  useEffect(() => {
    onBusyChange(isRecording || isProcessing);
  }, [isRecording, isProcessing, onBusyChange]);

  useEffect(() => {
    if (!isRecording) return;
    setRecordingDuration(0);
    const timer = setInterval(() => setRecordingDuration((prev) => prev + 1), 1000);
    return () => clearInterval(timer);
  }, [isRecording]);

  const handleRecordPress = async () => {
    // First, so a refused press never reaches the account alert or the paywall.
    if (!isRecording && isCaptureLeaseHeld()) {
      Alert.alert('Error', MEETING_RECORDING_REFUSAL);
      return;
    }
    const recordingProvider = getTranscriptionProvider('dictation');
    if (!isRecording && recordingProvider === 'cloud' && accountRequiredForCloud(user)) {
      showAccountRequiredAlert('recording');
      return;
    }

    if (!isSupported) {
      Alert.alert(
        'Recording Unavailable',
        'Audio recording is not supported in Expo Go. Please build and run a development client to test recording features.',
      );
      return;
    }

    try {
      if (isRecording) {
        await stopRecording();
        return;
      }
      const beginRecording = async () => {
        safeHaptics('heavy');
        await startRecording();
      };
      if (recordingProvider === 'cloud' && user) {
        await registerSuperwallGate({
          placement: SUPERWALL_PLACEMENTS.cloudTranscriptionStart,
          params: usage ? buildUsageGateParams(usage) : undefined,
          requiresAccount: false,
          feature: () => {
            beginRecording().catch(() => {});
          },
        });
        return;
      }
      await beginRecording();
    } catch {
      // The hook's onError already surfaced this to the user.
    }
  };

  return (
    <>
      <View className="mt-6 items-center">
        <Pressable
          testID="home-record-button"
          onPress={handleRecordPress}
          disabled={!isSupported || (!isRecording && (isProcessing || blocked))}
          accessibilityRole="button"
          accessibilityLabel="Record"
          className="h-28 w-28 items-center justify-center rounded-full active:opacity-85"
          style={[
            styles.recordButton,
            !isSupported && { backgroundColor: palette.surfaceTertiary },
          ]}
        >
          {isSupported ? <GradientGlassSurface shape="circle" /> : null}
          {isProcessing ? (
            <ProcessingWaveform color="#fff" size={32} />
          ) : (
            <SystemIcon name="mic.fill" mdName="Mic" size={36} color="#FFFFFF" />
          )}
        </Pressable>
        <Text className="mt-4 text-sm text-secondaryLabel">
          {isProcessing ? 'Processing…' : 'Tap to record'}
        </Text>
      </View>

      <RecordingOverlay
        visible={isRecording}
        amplitude={currentAmplitude}
        waveformData={waveformData}
        durationSeconds={recordingDuration}
        onDone={handleRecordPress}
        onDiscard={cancelRecording}
      />

      <HomeToast
        visible={showNoSpeechToast}
        name="mic.slash.fill"
        mdName="MicOff"
        color="tertiaryLabel"
        text="No speech detected"
        top={insets.top + 56}
      />
    </>
  );
}

function HistoryRow({
  transcript,
  isRetrying,
  onOpen,
  onCopy,
  onRetry,
  onDelete,
}: {
  transcript: Transcript;
  isRetrying: boolean;
  onOpen: () => void;
  onCopy: () => void;
  onRetry: () => void;
  onDelete: () => void;
}) {
  const { palette } = useThemePalette();
  const isFailed = transcript.status === 'failed';
  return (
    <SwipeableCard
      inset
      onDelete={onDelete}
      cardBackground={isFailed ? palette.redSurface : palette.surfacePrimary}
    >
      <Pressable
        onPress={() => {
          if (!isFailed) onOpen();
        }}
        className={
          'flex-row items-start justify-between px-[14px] py-3 ' +
          (isFailed ? 'bg-red-surface' : 'active:bg-tertiarySystemFill')
        }
      >
        <View className="mr-3 flex-1 gap-[3px]">
          <Text className="text-xs text-secondaryLabel" style={{ fontVariant: ['tabular-nums'] }}>
            {transcriptMeta(transcript)}
          </Text>
          {isFailed ? (
            <View>
              <View className="flex-row items-center gap-1.5">
                <SystemIcon
                  name="exclamationmark.circle.fill"
                  mdName="AlertCircle"
                  size={14}
                  color="redSolid"
                />
                <Text className="text-sm font-semibold text-red-text">Transcription failed</Text>
              </View>
              {transcript.errorMessage ? (
                <Text className="mt-1 text-xs leading-4 text-secondaryLabel" numberOfLines={2}>
                  {transcript.errorMessage}
                </Text>
              ) : null}
            </View>
          ) : (
            <Text className="text-sm leading-[19px] text-label" numberOfLines={2}>
              {transcript.text}
            </Text>
          )}
        </View>
        {isFailed ? (
          <Pressable
            onPress={(e) => {
              e.stopPropagation();
              onRetry();
            }}
            disabled={isRetrying || !transcript.audioUrl}
            className="mt-1 h-8 w-8 items-center justify-center rounded-full border border-red-border bg-surface-primary active:opacity-70 disabled:opacity-40"
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
            accessibilityLabel="Retry transcription"
          >
            {isRetrying ? (
              <ActivityIndicator size="small" color={palette.redSolid} />
            ) : (
              <SystemIcon name="arrow.clockwise" mdName="RotateCcw" size={14} color="redSolid" />
            )}
          </Pressable>
        ) : (
          <Pressable
            onPress={(e) => {
              e.stopPropagation();
              onCopy();
            }}
            className="mt-1 p-1.5 active:opacity-70"
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
            accessibilityLabel="Copy transcript"
          >
            <SystemIcon name="doc.on.doc" mdName="Copy" size={14} color="tertiaryLabel" />
          </Pressable>
        )}
      </Pressable>
    </SwipeableCard>
  );
}

function HomeToast({
  visible,
  name,
  mdName,
  color,
  text,
  top,
}: {
  visible: boolean;
  name: string;
  mdName: LucideIconName;
  color: string;
  text: string;
  top: number;
}) {
  const { palette, isDark } = useThemePalette();
  if (!visible) return null;
  return (
    <Animated.View
      entering={FadeInDown.duration(250)}
      exiting={FadeOutDown.duration(200)}
      pointerEvents="none"
      style={[
        styles.toastWrapper,
        {
          top,
          backgroundColor: palette.surfacePrimary,
          boxShadow: isDark
            ? '0px 8px 24px rgba(0, 0, 0, 0.45)'
            : '0px 6px 20px rgba(0, 0, 0, 0.10)',
        },
      ]}
    >
      <View style={[styles.toastClip, { borderColor: palette.borderDefault }]}>
        <Glass className="rounded-full">
          <View style={styles.toastInner}>
            <SystemIcon name={name} mdName={mdName} size={14} color={color} />
            <Text className="shrink text-sm font-semibold text-label">{text}</Text>
          </View>
        </Glass>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  recordButton: {
    backgroundColor: BRAND,
    overflow: 'hidden',
    borderCurve: 'continuous',
    boxShadow: '0px 1px 3px rgba(0,0,0,0.08)',
  },
  transcriptsCardRadius: {
    borderRadius: CARD_RADIUS,
    borderCurve: 'continuous',
  },
  toastWrapper: {
    position: 'absolute',
    alignSelf: 'center',
    maxWidth: '88%',
    borderRadius: 999,
    borderCurve: 'continuous',
    zIndex: 300,
  },
  toastClip: {
    overflow: 'hidden',
    borderRadius: 999,
    borderCurve: 'continuous',
    borderWidth: 1,
  },
  toastInner: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 11,
    gap: 8,
  },
});

const handoffStyles = StyleSheet.create({
  phoneFrame: {
    width: 220,
    height: 290,
    borderRadius: 36,
    borderCurve: 'continuous',
    borderWidth: 5,
    overflow: 'hidden',
  },
  phoneInner: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 56,
    paddingBottom: 14,
  },
  waveformWrapper: {
    alignItems: 'center',
  },
  illustrationCaption: {
    marginTop: 14,
    fontSize: 13,
    fontWeight: '600',
  },
  illustrationSubcaption: {
    marginTop: 2,
    fontSize: 11,
    fontWeight: '500',
  },
  homeIndicatorRow: {
    width: '100%',
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  homeIndicator: {
    width: 110,
    height: 4,
    borderRadius: 2,
  },
  pulseCircle: {
    position: 'absolute',
    width: 72,
    height: 72,
    borderRadius: 36,
  },
  // Faux iOS home indicator pinned to the bottom edge, matching the native
  // bar's dimensions so the "swipe right on the bar" hint points at something
  // concrete. `label` keeps it black on light and white in dark, like the system.
  screenIndicatorRow: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 8,
    alignItems: 'center',
  },
  screenIndicator: {
    width: 140,
    height: 5,
    borderRadius: 3,
  },
});
