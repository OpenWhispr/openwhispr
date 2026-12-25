import React from 'react';
import { AccessibilityInfo, Alert, Platform } from 'react-native';
import { act, fireEvent, render } from '@testing-library/react-native';

const mockGetDocumentAsync = jest.fn();
const mockDeleteAsync = jest.fn(async (..._args: unknown[]) => undefined);
const mockOpenPinToShareSheet = jest.fn(async () => true);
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
jest.mock('@/lib/shareSheetPin', () => ({
  openPinToShareSheet: () => mockOpenPinToShareSheet(),
}));
jest.mock('@/components/ui/SystemIcon', () => ({
  SystemIcon: () => null,
}));
jest.mock('@/components/notes/GroupedList', () => {
  const { Pressable: RNPressable, View } = require('react-native');
  const GroupedList = ({ children }: { children: React.ReactNode }) => <View>{children}</View>;
  GroupedList.Row = ({
    children,
    onPress,
    disabled,
    testID,
    accessibilityRole,
    accessibilityLabel,
  }: {
    children: React.ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    testID?: string;
    accessibilityRole?: string;
    accessibilityLabel?: string;
  }) =>
    onPress ? (
      <RNPressable
        onPress={onPress}
        disabled={disabled}
        testID={testID}
        accessibilityRole={accessibilityRole}
        accessibilityLabel={accessibilityLabel}
      >
        {children}
      </RNPressable>
    ) : (
      <View testID={testID}>{children}</View>
    );
  return { GroupedList };
});

type CapturedFormSheetProps = {
  visible?: boolean;
  onClose?: () => void;
  onDismiss?: () => void;
  dismissible?: boolean;
  isSubmitting?: boolean;
  submitLabel?: string;
  canSubmit?: boolean;
  onSubmit?: () => void;
};

let lastFormSheetProps: CapturedFormSheetProps = {};
jest.mock('@/components/ui/FormSheet', () => ({
  FormSheet: (props: CapturedFormSheetProps & { children: React.ReactNode }) => {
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
  isGuest: boolean;
} = {
  user: { id: 'user-1' },
  isGuest: false,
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
import { modelDownloadHref } from '@/lib/modelDownloadLink';
import { ImportCallSheet } from '../ImportCallSheet';

describe('ImportCallSheet', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetDocumentAsync.mockReset().mockResolvedValue({ canceled: true, assets: null });
    mockOpenPinToShareSheet.mockReset().mockResolvedValue(true);
    mockImportAudioIntoMeetingNote.mockReset().mockResolvedValue({ id: 1 });
    lastFormSheetProps = {};
    mockAuthState.user = { id: 'user-1' };
    mockAuthState.isGuest = false;
    mockProcessingModeState.activeMode = 'cloud';
    mockIsLocalAsrModelReady.mockResolvedValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('imports a valid picked audio file, cleans up cache copy, closes sheet, and navigates after onDismiss on iOS', async () => {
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
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(mockDeleteAsync).toHaveBeenCalledWith('file:///cache/call.m4a', { idempotent: true });

    act(() => {
      lastFormSheetProps.onDismiss?.();
    });

    expect(mockRouterPush).toHaveBeenCalledWith('/(tabs)/(notes)/77');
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

  it('rejects non-Opus unsupported files (e.g. .pdf) and cleans up cache copy', async () => {
    mockGetDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: 'file:///cache/transcript.pdf',
          name: 'transcript.pdf',
          mimeType: 'application/pdf',
        },
      ],
    });

    const { getByTestId, findByText } = render(<ImportCallSheet visible onClose={jest.fn()} />);

    await act(async () => {
      fireEvent.press(getByTestId('import-submit'));
    });

    expect(await findByText(/Unsupported file type/i)).toBeTruthy();
    expect(mockImportAudioIntoMeetingNote).not.toHaveBeenCalled();
    expect(mockDeleteAsync).toHaveBeenCalledWith('file:///cache/transcript.pdf', {
      idempotent: true,
    });
  });

  it('resets cleanly without error when the document picker is canceled', async () => {
    mockGetDocumentAsync.mockResolvedValue({ canceled: true, assets: null });

    const { getByTestId, queryByText } = render(<ImportCallSheet visible onClose={jest.fn()} />);

    await act(async () => {
      fireEvent.press(getByTestId('import-submit'));
    });

    expect(lastFormSheetProps.dismissible).toBe(true);
    expect(lastFormSheetProps.canSubmit).toBe(true);
    expect(lastFormSheetProps.isSubmitting).toBe(false);
    expect(mockImportAudioIntoMeetingNote).not.toHaveBeenCalled();
    expect(mockDeleteAsync).not.toHaveBeenCalled();
    expect(queryByText(/Unsupported|Couldn't/i)).toBeNull();
  });

  it('ignores double-taps while async isLocalAsrModelReady preflight is in flight', async () => {
    mockProcessingModeState.activeMode = 'private';
    let resolveReady!: (ready: boolean) => void;
    mockIsLocalAsrModelReady.mockReturnValue(
      new Promise((resolve) => {
        resolveReady = resolve;
      }),
    );
    mockGetDocumentAsync.mockResolvedValue({ canceled: true, assets: null });

    render(<ImportCallSheet visible onClose={jest.fn()} />);

    const submit = lastFormSheetProps.onSubmit;
    await act(async () => {
      submit?.();
      submit?.();
      await Promise.resolve();
    });

    expect(mockIsLocalAsrModelReady).toHaveBeenCalledTimes(1);
    expect(lastFormSheetProps.dismissible).toBe(false);
    expect(lastFormSheetProps.canSubmit).toBe(false);

    await act(async () => {
      resolveReady(true);
      await Promise.resolve();
    });

    expect(mockGetDocumentAsync).toHaveBeenCalledTimes(1);
    expect(lastFormSheetProps.dismissible).toBe(true);
    expect(lastFormSheetProps.canSubmit).toBe(true);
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

  it('alerts with Download shortcut upfront in Private mode and navigates via onDismiss on iOS', async () => {
    mockProcessingModeState.activeMode = 'private';
    mockIsLocalAsrModelReady.mockResolvedValue(false);
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const onClose = jest.fn();

    const { getByTestId } = render(<ImportCallSheet visible onClose={onClose} />);
    await act(async () => {
      fireEvent.press(getByTestId('import-submit'));
    });

    expect(alertSpy).toHaveBeenCalledWith(
      'Speech model needed',
      expect.stringMatching(/Account → AI Models/i),
      expect.any(Array),
    );
    expect(mockGetDocumentAsync).not.toHaveBeenCalled();

    const buttons = alertSpy.mock.calls[0]?.[2] as { text?: string; onPress?: () => void }[];
    const downloadButton = buttons.find((b) => b.text === 'Download');
    expect(downloadButton?.onPress).toBeDefined();

    act(() => {
      downloadButton?.onPress?.();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).not.toHaveBeenCalled();

    act(() => {
      lastFormSheetProps.onDismiss?.();
    });

    expect(mockRouterPush).toHaveBeenCalledWith(modelDownloadHref('speech'));
    alertSpy.mockRestore();
  });

  it('prompts signed-out Cloud-mode users to sign in and navigates to Account via onDismiss on iOS', async () => {
    mockAuthState.user = null;
    mockProcessingModeState.activeMode = 'cloud';
    mockIsLocalAsrModelReady.mockResolvedValue(false);
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const onClose = jest.fn();

    const { getByTestId, findByText } = render(<ImportCallSheet visible onClose={onClose} />);
    await act(async () => {
      fireEvent.press(getByTestId('import-submit'));
    });

    expect(await findByText(/Sign in to import call recordings in Cloud mode/i)).toBeTruthy();
    expect(alertSpy).toHaveBeenCalledWith(
      'Sign in required',
      expect.stringMatching(/Account → AI Models/i),
      expect.any(Array),
    );
    expect(mockGetDocumentAsync).not.toHaveBeenCalled();

    const buttons = alertSpy.mock.calls[0]?.[2] as { text?: string; onPress?: () => void }[];
    const accountButton = buttons.find((b) => b.text === 'Account');
    act(() => {
      accountButton?.onPress?.();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).not.toHaveBeenCalled();

    act(() => {
      lastFormSheetProps.onDismiss?.();
    });
    expect(mockRouterPush).toHaveBeenCalledWith('/(account)');
    alertSpy.mockRestore();
  });

  it('prompts anonymous Cloud-mode users to create an account and navigates to /auth via onDismiss on iOS', async () => {
    mockAuthState.user = { id: 'anon-1', isAnonymous: true };
    mockProcessingModeState.activeMode = 'cloud';
    mockIsLocalAsrModelReady.mockResolvedValue(false);
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const onClose = jest.fn();

    const { getByTestId, findByText } = render(<ImportCallSheet visible onClose={onClose} />);
    await act(async () => {
      fireEvent.press(getByTestId('import-submit'));
    });

    expect(
      await findByText(/Create an account to import call recordings in Cloud mode/i),
    ).toBeTruthy();
    expect(alertSpy).toHaveBeenCalledWith(
      'Create an account',
      expect.stringMatching(/Account → AI Models/i),
      expect.any(Array),
    );

    const buttons = alertSpy.mock.calls[0]?.[2] as { text?: string; onPress?: () => void }[];
    const createButton = buttons.find((b) => b.text === 'Create Account');
    act(() => {
      createButton?.onPress?.();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).not.toHaveBeenCalled();

    act(() => {
      lastFormSheetProps.onDismiss?.();
    });
    expect(mockRouterPush).toHaveBeenCalledWith('/auth');
    alertSpy.mockRestore();
  });

  it('shows a friendly error and cleans up cached file when importAudioIntoMeetingNote rejects', async () => {
    mockGetDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///cache/broken.m4a', name: 'broken.m4a', mimeType: 'audio/m4a' }],
    });
    mockImportAudioIntoMeetingNote.mockRejectedValue(
      Object.assign(new Error('transcode failed'), { code: 'AUDIO_TRANSCODE_ERROR' }),
    );
    const onClose = jest.fn();

    const { getByTestId, findByText } = render(<ImportCallSheet visible onClose={onClose} />);

    await act(async () => {
      fireEvent.press(getByTestId('import-submit'));
    });

    expect(await findByText(/Couldn't read this audio file/i)).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(mockDeleteAsync).toHaveBeenCalledWith('file:///cache/broken.m4a', { idempotent: true });
    expect(lastFormSheetProps.dismissible).toBe(true);
    expect(lastFormSheetProps.isSubmitting).toBe(false);
  });

  it('disables FormSheet dismiss while picking and while transcoding is in progress', async () => {
    let resolvePicker!: (val: {
      canceled: false;
      assets: { uri: string; name: string; mimeType: string }[];
    }) => void;
    let resolveImport!: (val: { id: number }) => void;

    mockGetDocumentAsync.mockReturnValue(
      new Promise((resolve) => {
        resolvePicker = resolve;
      }),
    );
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

    // Picking phase: dismissible=false, canSubmit=false, isSubmitting=false
    expect(lastFormSheetProps.dismissible).toBe(false);
    expect(lastFormSheetProps.canSubmit).toBe(false);
    expect(lastFormSheetProps.isSubmitting).toBe(false);

    await act(async () => {
      resolvePicker({
        canceled: false,
        assets: [{ uri: 'file:///cache/long.m4a', name: 'long.m4a', mimeType: 'audio/m4a' }],
      });
      await Promise.resolve();
    });

    // Importing phase: dismissible=false, canSubmit=false, isSubmitting=true
    expect(lastFormSheetProps.dismissible).toBe(false);
    expect(lastFormSheetProps.canSubmit).toBe(false);
    expect(lastFormSheetProps.isSubmitting).toBe(true);

    await act(async () => {
      resolveImport({ id: 88 });
      await Promise.resolve();
    });

    expect(lastFormSheetProps.dismissible).toBe(true);
    expect(lastFormSheetProps.canSubmit).toBe(true);
    expect(lastFormSheetProps.isSubmitting).toBe(false);
  });

  it('aborts before importing and still deletes pickedCacheUri when unmounted while DocumentPicker is pending', async () => {
    let resolvePicker!: (val: {
      canceled: false;
      assets: { uri: string; name: string; mimeType: string }[];
    }) => void;
    mockGetDocumentAsync.mockReturnValue(
      new Promise((resolve) => {
        resolvePicker = resolve;
      }),
    );

    const { getByTestId, unmount } = render(<ImportCallSheet visible onClose={jest.fn()} />);

    await act(async () => {
      fireEvent.press(getByTestId('import-submit'));
      await Promise.resolve();
    });

    unmount();

    await act(async () => {
      resolvePicker({
        canceled: false,
        assets: [{ uri: 'file:///cache/late.m4a', name: 'late.m4a', mimeType: 'audio/m4a' }],
      });
      await Promise.resolve();
    });

    expect(mockImportAudioIntoMeetingNote).not.toHaveBeenCalled();
    expect(mockDeleteAsync).toHaveBeenCalledWith('file:///cache/late.m4a', { idempotent: true });
  });

  it('announces error messages for accessibility with alert role', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    mockGetDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///cache/note.webm', name: 'note.webm', mimeType: 'audio/webm' }],
    });

    const { getByTestId, findByRole } = render(<ImportCallSheet visible onClose={jest.fn()} />);

    await act(async () => {
      fireEvent.press(getByTestId('import-submit'));
    });

    const alertNode = await findByRole('alert');
    expect(alertNode).toBeTruthy();
    expect(announceSpy).toHaveBeenCalledWith(
      expect.stringMatching(/export the recording as M4A, WAV, MP3, or OPUS/i),
    );
  });

  it('opens the iOS Share Sheet for pinning, shows the top guide banner, blocks double-taps, and stays dismissible', async () => {
    let resolvePin!: (opened: boolean) => void;
    mockOpenPinToShareSheet.mockReturnValue(
      new Promise((resolve) => {
        resolvePin = resolve;
      }),
    );

    const { getByTestId, queryByTestId } = render(<ImportCallSheet visible onClose={jest.fn()} />);

    expect(queryByTestId('pin-share-sheet-banner')).toBeNull();

    await act(async () => {
      fireEvent.press(getByTestId('pin-share-sheet-button'));
      fireEvent.press(getByTestId('pin-share-sheet-button'));
      await Promise.resolve();
    });

    expect(mockOpenPinToShareSheet).toHaveBeenCalledTimes(1);
    expect(getByTestId('pin-share-sheet-banner')).toBeTruthy();
    expect(lastFormSheetProps.dismissible).toBe(true);
    expect(lastFormSheetProps.canSubmit).toBe(false);
    expect(lastFormSheetProps.isSubmitting).toBe(false);

    await act(async () => {
      resolvePin(true);
      await Promise.resolve();
    });

    expect(queryByTestId('pin-share-sheet-banner')).toBeNull();
    expect(lastFormSheetProps.dismissible).toBe(true);
    expect(lastFormSheetProps.canSubmit).toBe(true);
  });

  it('allows closing the sheet if Share Sheet presentation stalls and recovers cleanly on reopen', async () => {
    let resolveStalledPin!: (opened: boolean) => void;
    mockOpenPinToShareSheet.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStalledPin = resolve;
      }),
    );
    const onClose = jest.fn();

    const { getByTestId, queryByTestId } = render(<ImportCallSheet visible onClose={onClose} />);

    await act(async () => {
      fireEvent.press(getByTestId('pin-share-sheet-button'));
      await Promise.resolve();
    });

    expect(getByTestId('pin-share-sheet-banner')).toBeTruthy();

    act(() => {
      lastFormSheetProps.onClose?.();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(queryByTestId('pin-share-sheet-banner')).toBeNull();
    expect(lastFormSheetProps.canSubmit).toBe(true);

    // Late rejection from the abandoned call must not surface a stale error.
    await act(async () => {
      resolveStalledPin(false);
      await Promise.resolve();
    });

    expect(queryByTestId('pin-share-sheet-banner')).toBeNull();
  });

  it('shows and announces a friendly error when pinning fails or is unavailable, then clears on retry', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    mockOpenPinToShareSheet.mockResolvedValueOnce(false);
    const { getByTestId, findByText, queryByText } = render(
      <ImportCallSheet visible onClose={jest.fn()} />,
    );

    await act(async () => {
      fireEvent.press(getByTestId('pin-share-sheet-button'));
    });

    expect(await findByText(/Couldn't open the Share Sheet right now/i)).toBeTruthy();
    expect(announceSpy).toHaveBeenCalledWith(
      expect.stringMatching(/Couldn't open the Share Sheet right now/i),
    );

    mockOpenPinToShareSheet.mockRejectedValueOnce(new Error('native error'));
    await act(async () => {
      fireEvent.press(getByTestId('pin-share-sheet-button'));
    });

    expect(await findByText(/Couldn't open the Share Sheet right now/i)).toBeTruthy();

    mockOpenPinToShareSheet.mockResolvedValueOnce(true);
    await act(async () => {
      fireEvent.press(getByTestId('pin-share-sheet-button'));
    });

    expect(queryByText(/Couldn't open the Share Sheet right now/i)).toBeNull();
    expect(lastFormSheetProps.dismissible).toBe(true);
  });

  it('does not announce errors if unmounted while Pin to Share Sheet is pending', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    let resolvePin!: (opened: boolean) => void;
    mockOpenPinToShareSheet.mockReturnValue(
      new Promise((resolve) => {
        resolvePin = resolve;
      }),
    );

    const { getByTestId, unmount } = render(<ImportCallSheet visible onClose={jest.fn()} />);

    await act(async () => {
      fireEvent.press(getByTestId('pin-share-sheet-button'));
      await Promise.resolve();
    });

    unmount();

    await act(async () => {
      resolvePin(false);
      await Promise.resolve();
    });

    expect(announceSpy).not.toHaveBeenCalled();
  });

  it('allows pinning to Share Sheet even while a live meeting is recording', async () => {
    const { getByTestId } = render(
      <MeetingOpenContext.Provider value={true}>
        <ImportCallSheet visible onClose={jest.fn()} />
      </MeetingOpenContext.Provider>,
    );

    expect(lastFormSheetProps.canSubmit).toBe(false);

    await act(async () => {
      fireEvent.press(getByTestId('pin-share-sheet-button'));
    });

    expect(mockOpenPinToShareSheet).toHaveBeenCalledTimes(1);
  });

  it('hides the iOS-only Pin to Share Sheet row on Android', () => {
    const originalPlatformOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    try {
      const { queryByTestId } = render(<ImportCallSheet visible onClose={jest.fn()} />);
      expect(queryByTestId('pin-share-sheet-button')).toBeNull();
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalPlatformOS, configurable: true });
    }
  });
});
