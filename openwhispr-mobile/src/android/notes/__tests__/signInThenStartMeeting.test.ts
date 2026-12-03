import { router } from 'expo-router';
import { signInThenStartMeeting } from '../start';

let mockUser: { id: string; isAnonymous: boolean } | null = null;
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('@/android/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: mockUser }) },
}));
jest.mock('@/android/store/useNotesStore', () => ({ useNotesStore: { getState: jest.fn() } }));
jest.mock('@/android/shared/lib/utils', () => ({ safeHaptics: jest.fn() }));

beforeEach(() => jest.mocked(router.push).mockClear());

it('keeps a guest’s folder and event, since a guest’s notes become the account’s', () => {
  mockUser = { id: 'guest', isAnonymous: true };
  signInThenStartMeeting({ folderId: 4, eventId: 9 });
  expect(router.push).toHaveBeenCalledWith({
    pathname: '/auth',
    params: { reason: 'meeting', returnTo: 'meeting', folderId: '4', eventId: '9' },
  });
});

it('drops them signed out, where signing in opens the account’s own notes', () => {
  mockUser = null;
  signInThenStartMeeting({ spaceId: 3, eventId: 9 });
  expect(router.push).toHaveBeenCalledWith({
    pathname: '/auth',
    params: { reason: 'meeting', returnTo: 'meeting' },
  });
});
