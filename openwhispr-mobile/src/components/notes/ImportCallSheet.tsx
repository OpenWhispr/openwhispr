import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { AccessibilityInfo, ActivityIndicator, Alert, Platform, View } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { router, type Href } from 'expo-router';
import { FormSheet } from '@/components/ui/FormSheet';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { GroupedList } from '@/components/notes/GroupedList';
import { useMeetingOpen } from '@/components/notes/liveMeetingNote';
import { canRunCloudMeeting } from '@/lib/accountAccess';
import { validatePickedCallAudio } from '@/lib/callImportAudio';
import { CallImportError, toFriendlyCallImportError } from '@/lib/callImportError';
import { LOCAL_MODEL_TITLES } from '@/lib/localModelCatalog';
import { modelDownloadHref } from '@/lib/modelDownloadLink';
import { openPinToShareSheet } from '@/lib/shareSheetPin';
import { safeHaptics } from '@/lib/utils';
import { useAuthStore } from '@/store/useAuthStore';
import { useNotesStore } from '@/store/useNotesStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';

interface ImportCallSheetProps {
  visible: boolean;
  onClose: () => void;
  folderId?: number;
  spaceId?: number;
  /** Set when opened from a team space or one of its folders. */
  isTeamContext?: boolean;
}

interface GuideStep {
  icon: ComponentProps<typeof SystemIcon>['name'];
  mdIcon: ComponentProps<typeof SystemIcon>['mdName'];
  title: string;
  description: string;
}

type ImportPhase = 'idle' | 'checking' | 'picking' | 'importing' | 'pinning';

const PIN_SHARE_SHEET_ERROR =
  "Couldn't open the Share Sheet right now. You can still pin OpenWhispr from WhatsApp or Apple Notes.";

const PIN_SHARE_SHEET_STEPS =
  'Swipe the app row to More (…) → Edit, then tap + next to OpenWhispr → Done.';

const IOS_CALL_STEPS: readonly GuideStep[] = [
  {
    icon: 'phone.fill',
    mdIcon: 'PhoneCall',
    title: '1. Record in Phone',
    description: 'Tap Record during any inbound or outbound iPhone call (iOS 18.1+).',
  },
  {
    icon: 'note.text',
    mdIcon: 'FileText',
    title: '2. Open Apple Notes',
    description: 'Find the saved recording in your Call Recordings folder after hanging up.',
  },
  {
    icon: 'square.and.arrow.up',
    mdIcon: 'Share',
    title: '3. Share to OpenWhispr',
    description:
      'In Apple Notes, touch and hold the recording → Share Audio → OpenWhispr. In WhatsApp, forward a voice note → Share → OpenWhispr.',
  },
];

export function ImportCallSheet({
  visible,
  onClose,
  folderId,
  spaceId,
  isTeamContext: isTeamContextProp,
}: ImportCallSheetProps) {
  const [phase, setPhase] = useState<ImportPhase>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const activeMode = useProcessingModeStore((s) => s.activeMode);
  const isFolderInSpace = useNotesStore((s) =>
    visible && isTeamContextProp === undefined && spaceId == null && folderId != null
      ? s.spaceFolders.some((f) => f.id === folderId)
      : false,
  );
  const isMeetingOpen = useMeetingOpen();
  const busyRef = useRef(false);
  const pinRunIdRef = useRef(0);
  const mountedRef = useRef(true);
  const pendingHrefRef = useRef<Href | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!visible) return;
    pendingHrefRef.current = null;
    if (!busyRef.current) {
      setErrorMessage(null);
    }
  }, [visible]);

  const isTeamContext = isTeamContextProp ?? (spaceId != null || isFolderInSpace);
  const showPrivateRedirectNotice = activeMode === 'private' && isTeamContext;

  const reportError = (message: string) => {
    setErrorMessage(message);
    AccessibilityInfo.announceForAccessibility(message);
  };

  const closeAndNavigate = (href: Href) => {
    if (Platform.OS === 'ios') {
      pendingHrefRef.current = href;
      onClose();
    } else {
      onClose();
      router.push(href);
    }
  };

  const handleModalDismiss = () => {
    const href = pendingHrefRef.current;
    if (!href) return;
    pendingHrefRef.current = null;
    router.push(href);
  };

  const handleClose = () => {
    if (busyRef.current && phase !== 'pinning') return;
    if (phase === 'pinning') {
      pinRunIdRef.current += 1;
      busyRef.current = false;
      setPhase('idle');
    }
    onClose();
  };

  const handlePinToShareSheet = async () => {
    if (busyRef.current) return;
    const runId = ++pinRunIdRef.current;
    busyRef.current = true;
    setPhase('pinning');
    setErrorMessage(null);
    let opened = false;
    try {
      opened = await openPinToShareSheet();
    } catch (error) {
      if (__DEV__) {
        console.warn('[ImportCallSheet] Failed to open Pin to Share Sheet:', error);
      }
      opened = false;
    } finally {
      if (pinRunIdRef.current === runId) {
        busyRef.current = false;
        if (mountedRef.current) {
          setPhase('idle');
        }
      }
    }
    if (pinRunIdRef.current === runId && mountedRef.current && !opened) {
      safeHaptics('error');
      reportError(PIN_SHARE_SHEET_ERROR);
    }
  };

  const handlePickAudio = async () => {
    if (busyRef.current || isMeetingOpen) return;
    busyRef.current = true;
    setPhase('checking');
    setErrorMessage(null);

    let pickedCacheUri: string | null = null;
    try {
      // Check local speech model readiness upfront so users don't download a large iCloud file
      // via DocumentPicker only to fail immediately afterward.
      const store = useNotesStore.getState();
      const auth = useAuthStore.getState();
      const user = auth.user;
      const mode = useProcessingModeStore.getState().activeMode;
      const isPrivate = mode === 'private' || auth.isGuest;
      const useCloud = canRunCloudMeeting(user, isPrivate ? 'private' : mode);
      if (!useCloud && !(await store.isLocalAsrModelReady())) {
        if (!mountedRef.current) return;
        if (isPrivate) {
          const missing = await store.missingMeetingAsrModel();
          if (!mountedRef.current) return;
          const title = missing ? LOCAL_MODEL_TITLES[missing] : 'an on-device speech model';
          Alert.alert(
            'Speech model needed',
            `Download ${title} in Account → AI Models → Dictation → Manage downloads, then try again.`,
            [
              { text: 'Not now', style: 'cancel' },
              {
                text: 'Download',
                onPress: () => closeAndNavigate(modelDownloadHref('speech')),
              },
            ],
          );
        } else {
          const anonymous = user?.isAnonymous === true;
          const message = anonymous
            ? 'Create an account to import call recordings in Cloud mode, or download an on-device speech model in Account → AI Models.'
            : 'Sign in to import call recordings in Cloud mode, or download an on-device speech model in Account → AI Models.';
          reportError(message);
          Alert.alert(anonymous ? 'Create an account' : 'Sign in required', message, [
            { text: 'Cancel', style: 'cancel' },
            anonymous
              ? { text: 'Create Account', onPress: () => closeAndNavigate('/auth') }
              : { text: 'Account', onPress: () => closeAndNavigate('/(account)') },
          ]);
        }
        return;
      }

      if (!mountedRef.current) return;
      setPhase('picking');

      const result = await DocumentPicker.getDocumentAsync({
        type: ['audio/*', 'audio/opus', 'audio/ogg', 'video/mp4'],
        copyToCacheDirectory: true,
      });
      if (result.canceled || !result.assets[0]?.uri) {
        return;
      }
      const asset = result.assets[0];
      pickedCacheUri = asset.uri;

      if (!mountedRef.current) return;

      const validationError = validatePickedCallAudio(asset.name, asset.mimeType);
      if (validationError) {
        throw new CallImportError('UNSUPPORTED_FORMAT', validationError);
      }

      setPhase('importing');

      const note = await store.importAudioIntoMeetingNote({
        audioUri: asset.uri,
        fileName: asset.name,
        folderId,
        spaceId,
      });
      if (!mountedRef.current) return;
      safeHaptics('success');
      store.setActiveNoteId(note.id);
      closeAndNavigate(`/(tabs)/(notes)/${note.id}`);
    } catch (error) {
      if (mountedRef.current) {
        safeHaptics('error');
        reportError(toFriendlyCallImportError(error));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setPhase('idle');
      }
      if (pickedCacheUri) {
        FileSystem.deleteAsync(pickedCacheUri, { idempotent: true }).catch(() => undefined);
      }
    }
  };

  return (
    <FormSheet
      visible={visible}
      onClose={handleClose}
      onDismiss={handleModalDismiss}
      dismissible={phase === 'idle' || phase === 'pinning'}
      isSubmitting={phase === 'importing'}
      title="Import Call or Voice Note"
      subtitle="Turn an iPhone call recording, WhatsApp voice note, or audio file into a transcript and summary."
      submitLabel={phase === 'importing' ? 'Importing…' : 'Choose Audio File'}
      canSubmit={phase === 'idle' && !isMeetingOpen}
      onSubmit={handlePickAudio}
    >
      <View className="pb-4">
        {phase === 'pinning' ? (
          <View
            testID="pin-share-sheet-banner"
            accessibilityLiveRegion="polite"
            className="mb-4 rounded-2xl border border-brand-border bg-brand-surface px-3.5 py-3"
          >
            <Text className="text-[13px] font-semibold text-brand-text">
              Pin OpenWhispr in the Share Sheet
            </Text>
            <Text className="mt-0.5 text-[13px] leading-[18px] text-secondaryLabel">
              {PIN_SHARE_SHEET_STEPS}
            </Text>
          </View>
        ) : null}

        {errorMessage ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="mb-4 px-1 text-[13px] leading-[18px] text-systemRed"
          >
            {errorMessage}
          </Text>
        ) : null}

        {isMeetingOpen ? (
          <Text
            accessibilityLiveRegion="polite"
            className="mb-4 px-1 text-[13px] leading-[18px] text-secondaryLabel"
          >
            Finish your current meeting recording before importing a call.
          </Text>
        ) : null}

        <GroupedList>
          {IOS_CALL_STEPS.map((step) => (
            <GroupedList.Row
              key={step.title}
              leadingIconSlot={
                <SystemIcon name={step.icon} mdName={step.mdIcon} size={22} color="brand" />
              }
            >
              <View className="py-1">
                <Text className="text-[15px] font-semibold text-label">{step.title}</Text>
                <Text className="mt-0.5 text-[13px] leading-[18px] text-secondaryLabel">
                  {step.description}
                </Text>
              </View>
            </GroupedList.Row>
          ))}
        </GroupedList>

        {Platform.OS === 'ios' ? (
          <View className="mt-4">
            <GroupedList>
              <GroupedList.Row
                leadingIconSlot={
                  <SystemIcon name="pin.fill" mdName="Pin" size={22} color="brand" />
                }
                onPress={handlePinToShareSheet}
                disabled={phase !== 'idle'}
                accessibilityRole="button"
                testID="pin-share-sheet-button"
              >
                <View className="flex-row items-center justify-between gap-3 py-1">
                  <View className="min-w-0 flex-1">
                    <Text className="text-[15px] font-semibold text-label">
                      Pin OpenWhispr to Share Sheet
                    </Text>
                    <Text className="mt-0.5 text-[13px] leading-[18px] text-secondaryLabel">
                      Keep OpenWhispr at the front when sharing voice notes. {PIN_SHARE_SHEET_STEPS}
                    </Text>
                  </View>
                  {phase === 'pinning' ? (
                    <ActivityIndicator size="small" />
                  ) : (
                    <SystemIcon
                      name="chevron.right"
                      mdName="ChevronRight"
                      size={13}
                      color="tertiaryLabel"
                    />
                  )}
                </View>
              </GroupedList.Row>
            </GroupedList>
          </View>
        ) : null}

        {showPrivateRedirectNotice ? (
          <Text className="mt-4 px-1 text-[13px] leading-[18px] text-secondaryLabel">
            Private mode saves imported calls to your Private Meetings folder.
          </Text>
        ) : null}
      </View>
    </FormSheet>
  );
}
