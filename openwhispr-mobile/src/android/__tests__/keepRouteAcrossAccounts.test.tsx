import React from 'react';
import { act, render } from '@testing-library/react-native';
import { router } from 'expo-router';
import { useKeepRouteAcrossAccounts } from '../useKeepRouteAcrossAccounts';

let mockSegments: string[] = ['auth'];
jest.mock('expo-router', () => ({
  router: { replace: jest.fn(), push: jest.fn() },
  useSegments: () => mockSegments,
  useGlobalSearchParams: () => ({ returnTo: 'meeting' }),
}));
jest.mock('@/android/lib/debugLog', () => ({ dlog: { info: jest.fn() } }));

function Probe({ revision }: { revision: number }) {
  useKeepRouteAcrossAccounts(revision);
  return null;
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.mocked(router.replace).mockClear();
  jest.mocked(router.push).mockClear();
});
afterEach(() => jest.useRealTimers());

it('reopens sign-in when the rebuilt navigator is back at Home', () => {
  mockSegments = ['auth'];
  const view = render(<Probe revision={1} />);
  view.rerender(<Probe revision={2} />);
  mockSegments = ['(tabs)', '(record)'];
  view.rerender(<Probe revision={2} />);
  act(() => jest.runAllTimers());
  expect(router.push).toHaveBeenCalledWith({ pathname: '/auth', params: { returnTo: 'meeting' } });
});

it('leaves a navigator that kept its screens alone, so sign-in never sends the person on twice', () => {
  mockSegments = ['auth'];
  const view = render(<Probe revision={1} />);
  view.rerender(<Probe revision={2} />);
  // Sign-in already sent the person to the recorder.
  mockSegments = ['(tabs)', '(notes)', 'meeting-record'];
  view.rerender(<Probe revision={2} />);
  act(() => jest.runAllTimers());
  expect(router.push).not.toHaveBeenCalled();
  expect(router.replace).not.toHaveBeenCalled();
});
