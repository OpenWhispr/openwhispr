import React from 'react';
import { render } from '@testing-library/react-native';
import { MeetingRecordScreen } from '@/screens/MeetingRecordScreen.android';

type MockUser = { id: string; isAnonymous: boolean } | null;
let mockUser: MockUser = null;
let mockMode: 'private' | 'cloud' = 'private';
let mockMeetingMode: string | undefined;
let mockProvider: string | undefined;
const mockLocalUnmount = jest.fn();
const mockCloudUnmount = jest.fn();

jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: Object.assign(
    (select: (state: { user: MockUser }) => unknown) => select({ user: mockUser }),
    { getState: () => ({ user: mockUser }) },
  ),
}));
jest.mock('@/android/store/useAuthStore', () => jest.requireMock('@/store/useAuthStore'));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: Object.assign(
    (select: (state: { activeMode: typeof mockMode }) => unknown) =>
      select({ activeMode: mockMode }),
    { getState: () => ({ activeMode: mockMode }) },
  ),
}));
jest.mock('@/android/shared/store/useProcessingModeStore', () =>
  jest.requireMock('@/store/useProcessingModeStore'),
);
jest.mock('@/android/store/useConfigStore', () => {
  const state = () => ({
    config: { inference: { meeting: { mode: mockMeetingMode, providerId: mockProvider } } },
  });
  return {
    useConfigStore: Object.assign((select: (value: unknown) => unknown) => select(state()), {
      getState: state,
    }),
  };
});
jest.mock('@/android/providers/liveMeeting', () => ({
  meetingKey: () =>
    mockMeetingMode === 'providers' && mockProvider
      ? { mode: 'providers', providerId: mockProvider }
      : null,
}));
jest.mock('expo-router', () => ({ router: {} }));
jest.mock('@/android/shared/lib/androidCopy', () => ({
  androidCopy: (_key: string, fallback: string) => fallback,
}));
jest.mock('@/android/CloudMeetingScreen', () => ({
  CloudMeetingScreen: function CloudScreen() {
    require('react').useEffect(() => () => mockCloudUnmount(), []);
    return require('react').createElement(
      require('react-native').Text,
      { testID: 'cloud' },
      'Cloud',
    );
  },
}));
jest.mock('@/android/MeetingRecordScreen', () => ({
  MeetingRecordScreen: function LocalScreen() {
    require('react').useEffect(() => () => mockLocalUnmount(), []);
    return require('react').createElement(
      require('react-native').Text,
      { testID: 'android-local' },
      'Local',
    );
  },
}));
jest.mock('@/screens/MeetingRecordScreen.tsx', () => ({
  MeetingRecordScreen: () =>
    require('react').createElement(require('react-native').Text, { testID: 'ios-default' }, 'iOS'),
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockUser = null;
  mockMode = 'private';
  mockMeetingMode = undefined;
  mockProvider = undefined;
});

it.each([
  { name: 'signed-in Local mode', user: { id: 'owner', isAnonymous: false }, mode: 'private' },
  { name: 'signed-out Local mode', user: null, mode: 'private' },
  { name: 'signed-out Cloud mode', user: null, mode: 'cloud' },
  { name: 'anonymous Cloud mode', user: { id: 'guest', isAnonymous: true }, mode: 'cloud' },
] as const)('uses the retained Android Local screen for $name', ({ user, mode }) => {
  mockUser = user;
  mockMode = mode;
  const view = render(<MeetingRecordScreen />);
  expect(view.getByTestId('android-local')).toBeTruthy();
  expect(view.queryByTestId('ios-default')).toBeNull();
  expect(view.queryByTestId('cloud')).toBeNull();
});

it('uses the reviewed Cloud screen for a signed-in Cloud meeting', () => {
  mockUser = { id: 'owner', isAnonymous: false };
  mockMode = 'cloud';
  const view = render(<MeetingRecordScreen />);
  expect(view.getByTestId('cloud')).toBeTruthy();
  expect(view.queryByTestId('android-local')).toBeNull();
  expect(view.queryByTestId('ios-default')).toBeNull();
});

it('unmounts each active screen when its account or mode no longer selects it', () => {
  mockUser = { id: 'owner', isAnonymous: false };
  const view = render(<MeetingRecordScreen />);
  mockMode = 'cloud';
  view.rerender(<MeetingRecordScreen />);
  expect(view.getByTestId('cloud')).toBeTruthy();
  expect(mockLocalUnmount).toHaveBeenCalledTimes(1);

  mockUser = null;
  view.rerender(<MeetingRecordScreen />);
  expect(view.getByTestId('android-local')).toBeTruthy();
  expect(mockCloudUnmount).toHaveBeenCalledTimes(1);
  expect(view.queryByTestId('ios-default')).toBeNull();
});

it('keeps a signed-in Cloud account on the phone when Meeting recording is On device', () => {
  mockUser = { id: 'owner', isAnonymous: false };
  mockMode = 'cloud';
  mockMeetingMode = 'local';
  const view = render(<MeetingRecordScreen />);
  expect(view.getByTestId('android-local')).toBeTruthy();
  expect(view.queryByTestId('cloud')).toBeNull();
});

it('uses the Cloud screen when Meeting recording is set to Cloud', () => {
  mockUser = { id: 'owner', isAnonymous: false };
  mockMode = 'cloud';
  mockMeetingMode = 'openwhispr';
  const view = render(<MeetingRecordScreen />);
  expect(view.getByTestId('cloud')).toBeTruthy();
});

it('leaves the Cloud screen when Meeting recording changes to On device', () => {
  mockUser = { id: 'owner', isAnonymous: false };
  mockMode = 'cloud';
  const view = render(<MeetingRecordScreen />);
  expect(view.getByTestId('cloud')).toBeTruthy();
  mockMeetingMode = 'local';
  view.rerender(<MeetingRecordScreen />);
  expect(view.getByTestId('android-local')).toBeTruthy();
  expect(mockCloudUnmount).toHaveBeenCalledTimes(1);
});

it.each([
  { name: 'signed out', user: null },
  { name: 'a guest', user: { id: 'guest', isAnonymous: true } },
] as const)('records a key meeting live on the Cloud screen when $name', ({ user }) => {
  mockUser = user;
  mockMode = 'cloud';
  mockMeetingMode = 'providers';
  mockProvider = 'deepgram';
  const view = render(<MeetingRecordScreen />);
  expect(view.getByTestId('cloud')).toBeTruthy();
});

it('keeps a signed-out On device meeting on the phone', () => {
  mockMeetingMode = 'local';
  const view = render(<MeetingRecordScreen />);
  expect(view.getByTestId('android-local')).toBeTruthy();
});
