import React from 'react';
import { Alert } from 'react-native';
import { act, fireEvent, render } from '@testing-library/react-native';

const mockGetDocumentAsync = jest.fn();
const mockDeleteAsync = jest.fn(async (..._args: unknown[]) => undefined);
const mockRouterPush = jest.fn();
const mockImportAudioIntoMeetingNote = jest.fn();
const mockSetActiveNoteId = jest.fn();
const mockIsLocalAsrModelReady = jest.fn(async () => true);
const mockMissingMeetingAsrModel = jest.fn(async () => 'openwhispr-ribbon-1');

jest.mock('expo-document-picker', () => ({
  getDocumentAsync: (...args: unknown[]) => mockGetDocumentAsync(...args),
}));
jest.mock('expo-file-system/legacy', () => ({
  deleteAsync: (...args: unknown[]) => mockDeleteAsync(...args),
}));
jest.mock('expo-router', () => ({
  router: { push: (...args: unknown[]) => mockRouterPush(...args) },
}));
jest.mock('@/lib/utils', () => ({
  safeHaptics: jest.fn(),
}));
jest.mock('@/components/ui/SystemIcon', () => ({
  SystemIcon: () => null,
}));
jest.mock('@/components/notes/GroupedList', () => {
  const { View } = require('react-native');
  const GroupedList = ({ children }: { children: React.ReactNode }) => <View>{children}</View>;
  GroupedList.Row = ({ children }: { children: React.ReactNode }) => <View>{children}</View>;
  return { GroupedList };
});

let lastFormSheetProps: Record<string, unknown> = {};
jest.mock('@/components/ui/FormSheet', () => ({
  FormSheet: (props: {
    visible: boolean;
    submitLabel: string;
    canSubmit: boolean;
    onSubmit: () => void;
    children: React.ReactNode;
  }) => {
    lastFormSheetProps = props;
    if (!props.visible) return null;
    const { View, Pressable: RNPressable, Text: RNText } = require('react-native');
    return (
      <View>
        {props.children}
        <RNPressable testID="import-submit" disabled={!props.canSubmit} onPress={props.onSubmit}>
          <RNText>{props.submitLabel}</RNText>
        </RNPressable>
      </View>
    );
  },
}));

const mockAuthState: {
  user: { id: string; isAnonymous?: boolean } | null;
} = {
  user: { id: 'user-1' },
};
const mockProcessingModeState: { activeMode: 'cloud' | 'private' } = {
  activeMode: 'cloud',
};

jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => mockAuthState },
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: (selector: (s: typeof mockProcessingModeState) => unknown) =>
    selector(mockProcessingModeState),
}));
// Also attach .getState to the mocked hook function.
const useProcessingModeStoreMock = require('@/store/useProcessingModeStore').useProcessingModeStore;
useProcessingModeStoreMock.getState = () => mockProcessingModeState;

const mockNotesStoreState = {
  spaceFolders: [],
  importAudioIntoMeetingNote: mockImportAudioIntoMeetingNote,
  setActiveNoteId: mockSetActiveNoteId,
  isLocalAsrModelReady: mockIsLocalAsrModelReady,
  missingMeetingAsrModel: mockMissingMeetingAsrModel,
};

jest.mock('@/store/useNotesStore', () => {
  const hook = (selector: (s: typeof mockNotesStoreState) => unknown) =>
    selector(mockNotesStoreState);
  (hook as unknown as { getState: () => typeof mockNotesStoreState }).getState = () =>
    mockNotesStoreState;
  return { useNotesStore: hook };
});

import { MeetingOpenContext } from '@/components/notes/liveMeetingNote';
import { ImportCallSheet } from '../ImportCallSheet';

describe('ImportCallSheet', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    lastFormSheetProps = {};
    mockAuthState.user = { id: 'user-1' };
    mockProcessingModeState.activeMode = 'cloud';
    mockIsLocalAsrModelReady.mockResolvedValue(true);
  });

  it('imports a valid picked audio file, cleans up cache copy, closes sheet, and navigates to note', async () => {
    mockGetDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: 'file:///cache/call.m4a',
          name: 'Call with Sarah.m4a',
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        },
      ],
    });
    mockImportAudioIntoMeetingNote.mockResolvedValue({ id: 77 });
    const onClose = jest.fn();

    const { getByTestId } = render(
      <ImportCallSheet visible onClose={onClose} folderId={5} spaceId={2} isTeamContext />,
    );

    await act(async () => {
      fireEvent.press(getByTestId('import-submit'));
    });

    expect(mockGetDocumentAsync).toHaveBeenCalledWith({
      type: ['audio/*', 'audio/opus', 'audio/ogg', 'video/mp4'],
      copyToCacheDirectory: true,
    });
    expect(mockImportAudioIntoMeetingNote).toHaveBeenCalledWith({
      audioUri: 'file:///cache/call.m4a',
      fileName: 'Call with Sarah.m4a',
      folderId: 5,
      spaceId: 2,
    });
    expect(mockSetActiveNoteId).toHaveBeenCalledWith(77);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).toHaveBeenCalledWith('/(tabs)/(notes)/77');
    expect(mockDeleteAsync).toHaveBeenCalledWith('file:///cache/call.m4a', { idempotent: true });
  });

  it('imports WhatsApp .opus voice notes cleanly', async () => {
    mockGetDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: 'file:///cache/AUDIO-2026-12-14-14-30-00.opus',
          name: 'AUDIO-2026-12-14-14-30-00.opus',
          mimeType: 'audio/opus',
        },
      ],
    });
    mockImportAudioIntoMeetingNote.mockResolvedValue({ id: 78 });
    const onClose = jest.fn();

    const { getByTestId } = render(<ImportCallSheet visible onClose={onClose} />);
    await act(async () => {
      fireEvent.press(getByTestId('import-submit'));
    });

    expect(mockImportAudioIntoMeetingNote).toHaveBeenCalledWith({
      audioUri: 'file:///cache/AUDIO-2026-12-14-14-30-00.opus',
      fileName: 'AUDIO-2026-12-14-14-30-00.opus',
      folderId: undefined,
      spaceId: undefined,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockDeleteAsync).toHaveBeenCalledWith('file:///cache/AUDIO-2026-12-14-14-30-00.opus', {
      idempotent: true,
    });
  });

  it('accepts .ogg/.oga files and parameterized Ogg MIME types (audio/ogg; codecs=opus, application/ogg)', async () => {
    mockGetDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: 'file:///cache/telegram-note.oga',
          name: 'telegram-note.oga',
          mimeType: 'audio/ogg; codecs=opus',
        },
      ],
    });
    mockImportAudioIntoMeetingNote.mockResolvedValue({ id: 79 });
    const onClose = jest.fn();

    const { getByTestId } = render(<ImportCallSheet visible onClose={onClose} />);
    await act(async () => {
      fireEvent.press(getByTestId('import-submit'));
    });

    expect(mockImportAudioIntoMeetingNote).toHaveBeenCalledWith({
      audioUri: 'file:///cache/telegram-note.oga',
      fileName: 'telegram-note.oga',
      folderId: undefined,
      spaceId: undefined,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('rejects WebM files with tailored message and cleans up cache copy', async () => {
    mockGetDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///cache/note.webm', name: 'note.webm', mimeType: 'audio/webm' }],
    });

    const { getByTestId, findByText } = render(<ImportCallSheet visible onClose={jest.fn()} />);

    await act(async () => {
      fireEvent.press(getByTestId('import-submit'));
    });

    expect(await findByText(/export the recording as M4A, WAV, MP3, or OPUS/i)).toBeTruthy();
    expect(mockImportAudioIntoMeetingNote).not.toHaveBeenCalled();
    expect(mockDeleteAsync).toHaveBeenCalledWith('file:///cache/note.webm', { idempotent: true });
  });

  it('disables submit and shows inline notice while a live meeting is recording', () => {
    const { getByText } = render(
      <MeetingOpenContext.Provider value={true}>
        <ImportCallSheet visible onClose={jest.fn()} />
      </MeetingOpenContext.Provider>,
    );

    expect(lastFormSheetProps.canSubmit).toBe(false);
    expect(getByText(/Finish your current meeting recording/i)).toBeTruthy();
  });

  it('shows Private-mode team redirect notice based on isTeamContext prop', () => {
    mockProcessingModeState.activeMode = 'private';
    const { getByText } = render(
      <ImportCallSheet visible onClose={jest.fn()} folderId={99} isTeamContext />,
    );
    expect(
      getByText(/Private mode saves imported calls to your Private Meetings folder/i),
    ).toBeTruthy();
  });

  it('alerts with Download shortcut upfront in Private mode when local ASR model is missing', async () => {
    mockProcessingModeState.activeMode = 'private';
    mockIsLocalAsrModelReady.mockResolvedValue(false);
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);

    const { getByTestId } = render(<ImportCallSheet visible onClose={jest.fn()} />);
    await act(async () => {
      fireEvent.press(getByTestId('import-submit'));
    });

    expect(alertSpy).toHaveBeenCalledWith(
      'Speech model needed',
      expect.stringMatching(/Settings → AI Models/i),
      expect.any(Array),
    );
    expect(mockGetDocumentAsync).not.toHaveBeenCalled();
    alertSpy.mockRestore();
  });

  it('disables FormSheet dismiss while transcoding is in progress', async () => {
    let resolveImport!: (val: { id: number }) => void;
    mockGetDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///cache/long.m4a', name: 'long.m4a', mimeType: 'audio/m4a' }],
    });
    mockImportAudioIntoMeetingNote.mockReturnValue(
      new Promise((resolve) => {
        resolveImport = resolve;
      }),
    );

    const { getByTestId } = render(<ImportCallSheet visible onClose={jest.fn()} />);
    await act(async () => {
      fireEvent.press(getByTestId('import-submit'));
      await Promise.resolve();
    });

    expect(lastFormSheetProps.dismissible).toBe(false);
    expect(lastFormSheetProps.isSubmitting).toBe(true);

    await act(async () => {
      resolveImport({ id: 88 });
      await Promise.resolve();
    });

    expect(lastFormSheetProps.dismissible).toBe(true);
    expect(lastFormSheetProps.isSubmitting).toBe(false);
  });
});
