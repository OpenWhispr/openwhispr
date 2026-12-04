import { act, renderHook, waitFor } from '@testing-library/react-native';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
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

import AsyncStorage from '@react-native-async-storage/async-storage';
import { calendarCardDismissedKey, useCalendarConnectCard } from '../useCalendarConnectCard';

beforeEach(async () => {
  mockUser = { id: 'user-1' };
  mockAccounts = [];
  mockLoad.mockClear();
  await AsyncStorage.clear();
});

it('shows to a signed-in user with no calendar once everything is read', async () => {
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

it('remembers a dismissal for that user only', async () => {
  const { result, unmount } = renderHook(() => useCalendarConnectCard());
  await waitFor(() => expect(result.current.visible).toBe(true));
  act(() => result.current.dismiss());
  expect(result.current.visible).toBe(false);
  await waitFor(async () =>
    expect(await AsyncStorage.getItem(calendarCardDismissedKey('user-1'))).toBe('1'),
  );
  unmount();

  const again = renderHook(() => useCalendarConnectCard());
  await act(async () => undefined);
  expect(again.result.current.visible).toBe(false);
  again.unmount();

  mockUser = { id: 'user-2' };
  const other = renderHook(() => useCalendarConnectCard());
  await waitFor(() => expect(other.result.current.visible).toBe(true));
});
