import { act, renderHook, waitFor } from '@testing-library/react-native';

let mockUser: { id: string } | null = { id: 'user-1' };
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) => selector({ user: mockUser }),
}));
let mockAccounts: unknown[] = [];
const mockLoad = jest.fn(async () => undefined);
jest.mock('@/store/useGoogleCalendarStore', () => ({
  useGoogleCalendarStore: (selector: (state: unknown) => unknown) =>
    selector({ accounts: mockAccounts, load: mockLoad }),
}));
jest.mock('react-native', () => {
  const actual = jest.requireActual('react-native');
  actual.Platform.OS = 'ios';
  return actual;
});

import { useCalendarConnectCard } from '../useCalendarConnectCard';

beforeEach(() => {
  mockUser = { id: 'user-1' };
  mockAccounts = [];
  mockLoad.mockClear();
});

it('shows to a signed-in user with no calendar once accounts are read', async () => {
  const { result } = renderHook(() => useCalendarConnectCard());
  expect(result.current.visible).toBe(false);
  await waitFor(() => expect(result.current.visible).toBe(true));
  expect(mockLoad).toHaveBeenCalled();
});

it('stays hidden while a Google account is connected', async () => {
  mockAccounts = [{ id: 1, ownerUserId: 'user-1' }];
  const { result } = renderHook(() => useCalendarConnectCard());
  await waitFor(() => expect(mockLoad).toHaveBeenCalled());
  await act(async () => undefined);
  expect(result.current.visible).toBe(false);
});

it('stays hidden when signed out', async () => {
  mockUser = null;
  const { result } = renderHook(() => useCalendarConnectCard());
  await act(async () => undefined);
  expect(result.current.visible).toBe(false);
  expect(mockLoad).not.toHaveBeenCalled();
});

it('ignores accounts belonging to another user', async () => {
  mockAccounts = [{ id: 1, ownerUserId: 'user-2' }];
  const { result } = renderHook(() => useCalendarConnectCard());
  await waitFor(() => expect(result.current.visible).toBe(true));
});
