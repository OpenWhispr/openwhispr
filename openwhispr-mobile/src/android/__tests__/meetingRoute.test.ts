import { meetingRecordsLive, meetingRoute } from '../meetingRouting';

let mockMeeting: { mode?: string; providerId?: string } | undefined;
let mockMode = 'cloud';
let mockUser: { id: string; isAnonymous: boolean } | null = null;
jest.mock('@/android/store/useConfigStore', () => ({
  useConfigStore: { getState: () => ({ config: { inference: { meeting: mockMeeting } } }) },
}));
jest.mock('@/android/shared/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: mockMode }) },
}));
jest.mock('@/android/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: mockUser }) },
}));
jest.mock('@/android/lib/accountAccess', () => ({
  requiresRealAccount: (user: { isAnonymous: boolean } | null) => !user || user.isAnonymous,
}));
jest.mock('../providers/liveMeeting', () => ({
  meetingKey: () => (mockMeeting?.mode === 'providers' ? mockMeeting : null),
}));

const account = { id: 'owner', isAnonymous: false };
const guest = { id: 'guest', isAnonymous: true };

it.each([
  ['On device, even for a Cloud account', { mode: 'local' }, 'cloud', account, 'on_device'],
  ['a key, signed out', { mode: 'providers', providerId: 'deepgram' }, 'cloud', null, 'own_key'],
  ['a key, as a guest', { mode: 'providers', providerId: 'openai' }, 'cloud', guest, 'own_key'],
  [
    'a key in Private mode',
    { mode: 'providers', providerId: 'openai' },
    'private',
    null,
    'own_key',
  ],
  ['Private mode with no key', undefined, 'private', account, 'private_mode'],
  ['OpenWhispr Cloud with an account', { mode: 'openwhispr' }, 'cloud', account, 'cloud'],
  ['OpenWhispr Cloud signed out', { mode: 'openwhispr' }, 'cloud', null, 'needs_account'],
  ['OpenWhispr Cloud as a guest', undefined, 'cloud', guest, 'needs_account'],
] as const)('%s', (_name, meeting, mode, user, route) => {
  mockMeeting = meeting;
  mockMode = mode;
  mockUser = user;
  expect(meetingRoute()).toBe(route);
});

it('records live only on OpenWhispr Cloud or a key', () => {
  expect(meetingRecordsLive('cloud')).toBe(true);
  expect(meetingRecordsLive('own_key')).toBe(true);
  expect(meetingRecordsLive('on_device')).toBe(false);
  expect(meetingRecordsLive('private_mode')).toBe(false);
  expect(meetingRecordsLive('needs_account')).toBe(false);
});
