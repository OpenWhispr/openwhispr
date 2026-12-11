import { act, renderHook, waitFor } from '@testing-library/react-native';

let mockUser: { id: string } | null = { id: 'user-1' };
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) => selector({ user: mockUser }),
}));
let mockAccounts: unknown[] = [];
let mockError: string | null = null;
const mockLoad = jest.fn<Promise<void>, []>(async () => undefined);
jest.mock('@/store/useGoogleCalendarStore', () => {
  const getState = () => ({ accounts: mockAccounts, error: mockError, load: mockLoad });
  const useGoogleCalendarStore = (selector: (state: unknown) => unknown) => selector(getState());
  useGoogleCalendarStore.getState = getState;
  return { useGoogleCalendarStore };
});
jest.mock('react-native', () => {
  const actual = jest.requireActual('react-native');
  actual.Platform.OS = 'ios';
  return actual;
});

import { useCalendarConnectCard } from '../useCalendarConnectCard';

beforeEach(() => {
  mockUser = { id: 'user-1' };
  mockAccounts = [];
  mockError = null;
  mockLoad.mockReset();
  mockLoad.mockResolvedValue(undefined);
});

it('shows to a signed-in user with no calendar once accounts are read', async () => {
  const { result } = renderHook(() => useCalendarConnectCard());
  expect(result.current.visible).toBe(false);
  await waitFor(() => expect(result.current.visible).toBe(true));
  expect(mockLoad).toHaveBeenCalled();
});

it('stays hidden while a Google account is connected and hides once connected', async () => {
  const { result, rerender } = renderHook(() => useCalendarConnectCard());
  await waitFor(() => expect(result.current.visible).toBe(true));

  mockAccounts = [{ id: 1, ownerUserId: 'user-1' }];
  rerender({});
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

it('never flashes when switching accounts before the new account loads', async () => {
  const { result, rerender } = renderHook(() => useCalendarConnectCard());
  await waitFor(() => expect(result.current.visible).toBe(true));

  let resolveSecondLoad!: () => void;
  mockLoad.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        resolveSecondLoad = resolve;
      }),
  );
  mockUser = { id: 'user-2' };
  mockAccounts = [];
  rerender({});

  expect(result.current.visible).toBe(false);

  mockAccounts = [{ id: 2, ownerUserId: 'user-2' }];
  await act(async () => {
    resolveSecondLoad();
  });
  expect(result.current.visible).toBe(false);
});

it('waits to reload after sign-out and sign-in as the same user', async () => {
  const { result, rerender } = renderHook(() => useCalendarConnectCard());
  await waitFor(() => expect(result.current.visible).toBe(true));

  mockUser = null;
  rerender({});
  expect(result.current.visible).toBe(false);

  let resolveSignInLoad!: () => void;
  mockLoad.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        resolveSignInLoad = resolve;
      }),
  );
  mockUser = { id: 'user-1' };
  rerender({});
  expect(result.current.visible).toBe(false);

  await act(async () => {
    resolveSignInLoad();
  });
  await waitFor(() => expect(result.current.visible).toBe(true));
});

it('stays hidden when loading calendar accounts fails', async () => {
  mockLoad.mockImplementationOnce(async () => {
    mockError = 'Failed to load Google Calendar';
  });
  const { result } = renderHook(() => useCalendarConnectCard());
  await waitFor(() => expect(mockLoad).toHaveBeenCalled());
  await act(async () => undefined);
  expect(result.current.visible).toBe(false);
});
