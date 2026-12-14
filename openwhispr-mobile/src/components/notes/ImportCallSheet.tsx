import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { Alert, View } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { router } from 'expo-router';
import { FormSheet } from '@/components/ui/FormSheet';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { GroupedList } from '@/components/notes/GroupedList';
import { useMeetingOpen } from '@/components/notes/liveMeetingNote';
import { canRunCloudMeeting } from '@/lib/accountAccess';
import { LOCAL_MODEL_TITLES } from '@/lib/localModelCatalog';
import { modelDownloadHref } from '@/lib/modelDownloadLink';
import { toFriendlyCallImportError } from '@/lib/callImportError';
import { safeHaptics } from '@/lib/utils';
import { useAuthStore } from '@/store/useAuthStore';
import { useNotesStore } from '@/store/useNotesStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';

interface ImportCallSheetProps {
  visible: boolean;
  onClose: () => void;
  folderId?: number;
  spaceId?: number;
  /** Set when opened from a team space or one of its folders (independent of transient spaceFolders cache). */
  isTeamContext?: boolean;
}

interface GuideStep {
  icon: ComponentProps<typeof SystemIcon>['name'];
  mdIcon: ComponentProps<typeof SystemIcon>['mdName'];
  title: string;
  description: string;
}

const ALLOWED_AUDIO_EXTENSIONS = new Set([
  'm4a',
  'mp3',
  'wav',
  'opus',
  'ogg',
  'oga',
  'aac',
  'caf',
  'aiff',
  'aif',
  'flac',
  'mp4',
]);

const UNSUPPORTED_CONTAINER_EXTENSIONS = new Set(['webm']);

const ALLOWED_AUDIO_MIME_TYPES = new Set([
  'audio/m4a',
  'audio/x-m4a',
  'audio/mp4',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/opus',
  'audio/ogg',
  'audio/aac',
  'audio/x-caf',
  'audio/aiff',
  'audio/x-aiff',
  'audio/flac',
  'audio/x-flac',
  'video/mp4',
]);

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

function validatePickedAudio(name?: string | null, mimeType?: string | null): string | null {
  const ext = name?.includes('.') ? name.split('.').pop()?.toLowerCase() : undefined;
  const baseMime = mimeType?.split(';')[0]?.trim().toLowerCase();
  if ((ext && UNSUPPORTED_CONTAINER_EXTENSIONS.has(ext)) || baseMime === 'audio/webm') {
    return "This audio format can't be imported into call notes yet. Export the recording as M4A, WAV, MP3, or OPUS and try again.";
  }
  if (ext && ALLOWED_AUDIO_EXTENSIONS.has(ext)) return null;
  if (baseMime && ALLOWED_AUDIO_MIME_TYPES.has(baseMime)) return null;
  return 'Unsupported file type. Please choose an M4A, WAV, MP3, OPUS, OGG, AAC, CAF, AIFF, or FLAC file.';
}

export function ImportCallSheet({
  visible,
  onClose,
  folderId,
  spaceId,
  isTeamContext: isTeamContextProp,
}: ImportCallSheetProps) {
  const [isImporting, setIsImporting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const activeMode = useProcessingModeStore((s) => s.activeMode);
  const spaceFolders = useNotesStore((s) => s.spaceFolders);
  const isMeetingOpen = useMeetingOpen();
  const importingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!visible) return;
    if (!importingRef.current) {
      setErrorMessage(null);
    }
  }, [visible]);

  const isTeamContext =
    isTeamContextProp ??
    (spaceId != null || (folderId != null && spaceFolders.some((f) => f.id === folderId)));
  const showPrivateRedirectNotice = activeMode === 'private' && isTeamContext;

  const handleClose = () => {
    if (importingRef.current) return;
    onClose();
  };

  const handlePickAudio = async () => {
    if (importingRef.current || isMeetingOpen) return;
    setErrorMessage(null);

    // Check local speech model readiness upfront so users don't download a large iCloud file
    // via DocumentPicker only to fail immediately afterward.
    const store = useNotesStore.getState();
    const user = useAuthStore.getState().user;
    const mode = useProcessingModeStore.getState().activeMode;
    const useCloud = canRunCloudMeeting(user, mode);
    if (!useCloud && !(await store.isLocalAsrModelReady())) {
      if (!mountedRef.current) return;
      if (mode === 'private') {
        const missing = await store.missingMeetingAsrModel();
        if (!mountedRef.current) return;
        const title = missing ? LOCAL_MODEL_TITLES[missing] : 'an on-device speech model';
        Alert.alert(
          'Speech model needed',
          `Download ${title} in Settings → AI Models → Dictation → Manage downloads, then try again.`,
          [
            { text: 'Not now', style: 'cancel' },
            {
              text: 'Download',
              onPress: () => {
                onClose();
                router.push(modelDownloadHref('speech'));
              },
            },
          ],
        );
      } else {
        setErrorMessage(
          'Sign in to import call recordings in Cloud mode, or download an on-device speech model in Settings → AI Models.',
        );
      }
      return;
    }

    importingRef.current = true;
    let pickedCacheUri: string | null = null;
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: ['audio/*', 'audio/opus', 'audio/ogg', 'video/mp4'],
        copyToCacheDirectory: true,
      });
      if (result.canceled || !result.assets[0]?.uri) {
        return;
      }
      const asset = result.assets[0];
      pickedCacheUri = asset.uri;

      const validationError = validatePickedAudio(asset.name, asset.mimeType);
      if (validationError) {
        throw new Error(validationError);
      }

      if (mountedRef.current) {
        setIsImporting(true);
      }

      const note = await store.importAudioIntoMeetingNote({
        audioUri: asset.uri,
        fileName: asset.name,
        folderId,
        spaceId,
      });
      safeHaptics('success');
      if (!mountedRef.current) return;
      store.setActiveNoteId(note.id);
      onClose();
      router.push(`/(tabs)/(notes)/${note.id}`);
    } catch (error) {
      safeHaptics('error');
      if (mountedRef.current) {
        setErrorMessage(toFriendlyCallImportError(error));
      }
    } finally {
      importingRef.current = false;
      if (mountedRef.current) {
        setIsImporting(false);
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
      dismissible={!isImporting}
      isSubmitting={isImporting}
      title="Import Call or Voice Note"
      subtitle="Turn an iPhone call recording, WhatsApp voice note, or audio file into a transcript and summary."
      submitLabel={isImporting ? 'Importing…' : 'Choose Audio File'}
      canSubmit={!isImporting && !isMeetingOpen}
      onSubmit={handlePickAudio}
    >
      <View className="pb-4">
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

        {isMeetingOpen ? (
          <Text
            accessibilityLiveRegion="polite"
            className="mt-4 px-1 text-[13px] leading-[18px] text-secondaryLabel"
          >
            Finish your current meeting recording before importing a call.
          </Text>
        ) : null}

        {showPrivateRedirectNotice ? (
          <Text className="mt-4 px-1 text-[13px] leading-[18px] text-secondaryLabel">
            Private mode saves imported calls to your Private Meetings folder.
          </Text>
        ) : null}

        {errorMessage ? (
          <Text
            accessibilityLiveRegion="polite"
            className="mt-4 px-1 text-[13px] leading-[18px] text-systemRed"
          >
            {errorMessage}
          </Text>
        ) : null}
      </View>
    </FormSheet>
  );
}
