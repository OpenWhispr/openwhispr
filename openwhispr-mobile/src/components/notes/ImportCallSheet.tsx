import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { router } from 'expo-router';
import { FormSheet } from '@/components/ui/FormSheet';
import { SystemIcon, type LucideIconName } from '@/components/ui/SystemIcon';
import { Text } from '@/components/ui/Text';
import { GroupedList } from '@/components/notes/GroupedList';
import { toFriendlyCallImportError } from '@/lib/sharedCallImport';
import { useNotesStore } from '@/store/useNotesStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { safeHaptics } from '@/lib/utils';

type ImportCallSheetProps = {
  visible: boolean;
  onClose: () => void;
  folderId?: number;
  spaceId?: number;
};

type GuideStep = {
  icon: string;
  mdIcon: LucideIconName;
  title: string;
  description: string;
};

const ALLOWED_AUDIO_EXTENSIONS = new Set([
  'm4a',
  'mp3',
  'wav',
  'aac',
  'caf',
  'aiff',
  'aif',
  'flac',
  'mp4',
]);

const ALLOWED_AUDIO_MIME_TYPES = new Set([
  'audio/m4a',
  'audio/x-m4a',
  'audio/mp4',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/aac',
  'audio/x-caf',
  'audio/aiff',
  'audio/x-aiff',
  'audio/flac',
]);

const IOS_CALL_STEPS: readonly GuideStep[] = [
  {
    icon: 'phone.badge.waveform',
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
      'Tap the audio block, choose Share, then OpenWhispr — or pick a saved audio file below.',
  },
];

function isSupportedPickedAudio(name?: string | null, mimeType?: string | null): boolean {
  const ext = name?.includes('.') ? name.split('.').pop()?.toLowerCase() : undefined;
  if (ext && ALLOWED_AUDIO_EXTENSIONS.has(ext)) return true;
  if (mimeType && ALLOWED_AUDIO_MIME_TYPES.has(mimeType.toLowerCase())) return true;
  return false;
}

export function ImportCallSheet({ visible, onClose, folderId, spaceId }: ImportCallSheetProps) {
  const [isImporting, setIsImporting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const activeMode = useProcessingModeStore((s) => s.activeMode);
  const spaceFolders = useNotesStore((s) => s.spaceFolders);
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
    spaceId != null || (folderId != null && spaceFolders.some((f) => f.id === folderId));
  const showPrivateRedirectNotice = activeMode === 'private' && isTeamContext;

  const handleClose = () => {
    if (importingRef.current) return;
    onClose();
  };

  const handlePickAudio = async () => {
    if (importingRef.current) return;
    setErrorMessage(null);
    importingRef.current = true;
    setIsImporting(true);
    let pickedCacheUri: string | null = null;
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: '*/*',
        copyToCacheDirectory: true,
      });
      if (result.canceled || !result.assets[0]?.uri) {
        return;
      }
      const asset = result.assets[0];
      pickedCacheUri = asset.uri;

      if (!isSupportedPickedAudio(asset.name, asset.mimeType)) {
        throw new Error('Unsupported file type. Please choose an M4A, WAV, MP3, or AAC file.');
      }

      const store = useNotesStore.getState();
      const note = await store.importAudioIntoMeetingNote({
        audioUri: asset.uri,
        fileName: asset.name,
        folderId,
        spaceId,
      });
      safeHaptics('success');
      if (!mountedRef.current) return;
      store.setActiveNoteId(note.id);
      importingRef.current = false;
      setIsImporting(false);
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
      title="Import Call Recording"
      subtitle="Turn an iPhone call recording or voice memo into a transcript and post-call summary."
      submitLabel={isImporting ? 'Importing…' : 'Choose Audio File'}
      canSubmit={!isImporting}
      onSubmit={handlePickAudio}
    >
      <GroupedList>
        {IOS_CALL_STEPS.map((step) => (
          <GroupedList.Row
            key={step.title}
            leadingIconSlot={
              <SystemIcon name={step.icon} mdName={step.mdIcon} size={22} color="brand" />
            }
          >
            <View className="py-0.5">
              <Text className="text-[16px] font-medium text-label">{step.title}</Text>
              <Text className="mt-0.5 text-[13px] leading-[18px] text-secondaryLabel">
                {step.description}
              </Text>
            </View>
          </GroupedList.Row>
        ))}
      </GroupedList>

      {showPrivateRedirectNotice ? (
        <Text className="mt-3 text-[13px] text-secondaryLabel">
          Private mode saves imported calls to your Private Meetings folder.
        </Text>
      ) : null}

      {errorMessage ? (
        <Text className="mt-3 text-[13px] text-systemRed">{errorMessage}</Text>
      ) : null}
    </FormSheet>
  );
}
