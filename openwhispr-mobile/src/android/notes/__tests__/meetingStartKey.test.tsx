import React from 'react';
import { act, render, renderHook } from '@testing-library/react-native';
import { useMeetingStart } from '../meetingStart';

const mockSheet = jest.fn((_props: Record<string, unknown>) => null);
let mockKey: { providerId: string } | null = null;
let mockOnDevice = false;
// Whether a Notes screen sits below the recorder (false: a link opened it on a cold start).
let mockCanDismiss = true;
let mockUser: { id: string; isAnonymous: boolean } | null = { id: 'owner', isAnonymous: false };
jest.mock('../sheets', () => ({
  StartSheet: (props: Record<string, unknown>) => mockSheet(props),
}));
let mockEvents: { id: number; startAt: string }[] = [];
jest.mock('../calendar', () => ({ useTodayMeetings: () => ({ events: mockEvents, now: 0 }) }));
jest.mock('../start', () => ({ startMeeting: jest.fn(), signInThenStartMeeting: jest.fn() }));
jest.mock('@/android/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: mockUser }) },
}));
jest.mock('@/android/lib/accountAccess', () => ({
  requiresRealAccount: (user: { isAnonymous: boolean } | null) => !user || user.isAnonymous,
}));
jest.mock('../../meetingRouting', () => ({
  meetingOnDevice: () => mockOnDevice,
  meetingRoute: () =>
    mockOnDevice
      ? 'on_device'
      : mockKey
        ? 'own_key'
        : !mockUser || mockUser.isAnonymous
          ? 'needs_account'
          : 'cloud',
}));
jest.mock('../../providers/liveMeeting', () => ({ meetingKey: () => mockKey }));
jest.mock('../../settings/ownKey', () => ({
  KEY_PROVIDERS: [
    { id: 'openai', name: 'OpenAI' },
    { id: 'deepgram', name: 'Deepgram' },
    { id: 'assemblyai', name: 'AssemblyAI' },
  ],
}));
jest.mock('expo-router', () => ({
  router: {
    push: jest.fn(),
    back: jest.fn(),
    replace: jest.fn(),
    canDismiss: () => mockCanDismiss,
  },
}));
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
jest.mock('@/store/useNotesStore', () => ({
  useNotesStore: { getState: () => ({ isLocalAsrModelReady: async () => true }) },
}));
jest.mock('@/android/store/useNotesStore', () => jest.requireMock('@/store/useNotesStore'));

function shownSheet(key: { providerId: string } | null, onDevice = false) {
  mockKey = key;
  mockOnDevice = onDevice;
  const { result } = renderHook(() => useMeetingStart({}));
  act(() => result.current.open(null));
  render(<>{result.current.sheet}</>);
  return mockSheet.mock.calls.at(-1)![0];
}

it('names the key chosen for meetings, as Settings does', () => {
  expect(shownSheet({ providerId: 'assemblyai' })).toMatchObject({
    keyName: 'AssemblyAI',
    onDevice: false,
  });
  expect(shownSheet({ providerId: 'deepgram' }).keyName).toBe('Deepgram');
});

it('shows OpenWhispr Cloud with no key, and On device over a key', () => {
  expect(shownSheet(null).keyName).toBeNull();
  expect(shownSheet({ providerId: 'openai' }, true)).toMatchObject({
    keyName: null,
    onDevice: true,
  });
});

describe('Start recording', () => {
  const { startMeeting, signInThenStartMeeting } = jest.requireMock('../start') as {
    startMeeting: jest.Mock;
    signInThenStartMeeting: jest.Mock;
  };
  beforeEach(() => {
    startMeeting.mockClear();
    signInThenStartMeeting.mockClear();
    mockUser = { id: 'owner', isAnonymous: false };
  });
  const start = (key: { providerId: string } | null, onDevice = false) => {
    const sheet = shownSheet(key, onDevice) as { onStart: () => void };
    act(() => sheet.onStart());
  };

  it('signs a signed-out person in first for OpenWhispr Cloud, then starts the meeting', () => {
    mockUser = null;
    start(null);
    expect(signInThenStartMeeting).toHaveBeenCalledTimes(1);
    expect(startMeeting).not.toHaveBeenCalled();
  });

  it.each([
    ['a key', { providerId: 'deepgram' }, false],
    ['On device', null, true],
  ])('starts at once when signed out with %s', (_name, key, onDevice) => {
    mockUser = null;
    start(key, onDevice);
    expect(startMeeting).toHaveBeenCalledWith(expect.objectContaining({ autostart: true }));
    expect(signInThenStartMeeting).not.toHaveBeenCalled();
  });

  it('starts at once on Cloud when signed in', () => {
    start(null);
    expect(startMeeting).toHaveBeenCalledTimes(1);
    expect(signInThenStartMeeting).not.toHaveBeenCalled();
  });
});

it('opens the sheet again with the notice the recorder sent back', () => {
  const { requestMeetingSheet } = jest.requireActual(
    '../meetingSheetRequest',
  ) as typeof import('../meetingSheetRequest');
  mockKey = null;
  const { result } = renderHook(() => useMeetingStart({}));
  act(() => requestMeetingSheet('mic'));
  render(<>{result.current.sheet}</>);
  expect(mockSheet.mock.calls.at(-1)![0]).toMatchObject({ visible: true, notice: 'mic' });
});

it('keeps the folder and calendar event of a start sent back, so Try again starts it there', () => {
  const { requestMeetingSheet } = jest.requireActual(
    '../meetingSheetRequest',
  ) as typeof import('../meetingSheetRequest');
  const { startMeeting } = jest.requireMock('../start') as {
    startMeeting: jest.Mock;
  };
  startMeeting.mockClear();
  mockKey = null;
  mockOnDevice = true;
  mockEvents = [{ id: 42, startAt: '2026-12-03T10:00:00Z' }];
  try {
    const { result } = renderHook(() => useMeetingStart({ folderId: 9 }));
    act(() => requestMeetingSheet('failed', { folderId: 5, spaceId: 3, eventId: 42 }));
    render(<>{result.current.sheet}</>);
    const props = mockSheet.mock.calls.at(-1)![0] as { event: unknown; onStart: () => void };
    expect(props.event).toEqual(mockEvents[0]);
    act(() => props.onStart());
    expect(startMeeting).toHaveBeenCalledWith({
      folderId: 5,
      spaceId: 3,
      eventId: 42,
      autostart: true,
    });
  } finally {
    mockEvents = [];
    mockOnDevice = false;
  }
});

it('opens Notes instead of going back to Home when a link opened the recorder on its own', () => {
  const { requestMeetingSheet } = jest.requireActual(
    '../meetingSheetRequest',
  ) as typeof import('../meetingSheetRequest');
  const { router } = jest.requireMock('expo-router') as {
    router: { back: jest.Mock; replace: jest.Mock };
  };
  router.back.mockClear();
  mockCanDismiss = false;
  try {
    requestMeetingSheet(null);
    expect(router.back).not.toHaveBeenCalled();
    expect(router.replace).toHaveBeenCalledWith('/(tabs)/(notes)');
  } finally {
    mockCanDismiss = true;
  }
});
