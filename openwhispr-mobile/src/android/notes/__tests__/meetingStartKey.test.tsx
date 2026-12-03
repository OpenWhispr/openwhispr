import React from 'react';
import { act, render, renderHook } from '@testing-library/react-native';
import { useMeetingStart } from '../meetingStart';

const mockSheet = jest.fn((_props: Record<string, unknown>) => null);
let mockKey: { providerId: string } | null = null;
let mockOnDevice = false;
let mockUser: { id: string; isAnonymous: boolean } | null = { id: 'owner', isAnonymous: false };
jest.mock('../sheets', () => ({
  StartSheet: (props: Record<string, unknown>) => mockSheet(props),
}));
jest.mock('../calendar', () => ({ useTodayMeetings: () => ({ events: [], now: 0 }) }));
jest.mock('../start', () => ({ startMeeting: jest.fn(), signInThenStartMeeting: jest.fn() }));
jest.mock('@/android/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: mockUser }) },
}));
jest.mock('@/android/lib/accountAccess', () => ({
  requiresRealAccount: (user: { isAnonymous: boolean } | null) => !user || user.isAnonymous,
}));
jest.mock('../../meetingRouting', () => ({ meetingOnDevice: () => mockOnDevice }));
jest.mock('../../providers/liveMeeting', () => ({ meetingKey: () => mockKey }));
jest.mock('../../settings/ownKey', () => ({
  KEY_PROVIDERS: [
    { id: 'openai', name: 'OpenAI' },
    { id: 'deepgram', name: 'Deepgram' },
    { id: 'assemblyai', name: 'AssemblyAI' },
  ],
}));
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), back: jest.fn(), canGoBack: () => true },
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
