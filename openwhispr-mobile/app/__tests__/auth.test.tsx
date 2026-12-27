import React from 'react';
import { render } from '@testing-library/react-native';

const mockReplace = jest.fn();
const mockBack = jest.fn();
let mockCanGoBack = false;
let mockParams: { returnTo?: string; superwallPlacement?: string } = {};
let mockAuthScreenProps: { hideGuestContinue?: boolean } = {};
type MockAuthState = { user: { id: string; isAnonymous: boolean } | null; isGuest: boolean };
let mockAuthState: MockAuthState = { user: null, isGuest: false };

jest.mock('expo-router', () => ({
  router: {
    replace: (...args: unknown[]) => mockReplace(...args),
    back: (...args: unknown[]) => mockBack(...args),
    canGoBack: () => mockCanGoBack,
  },
  useLocalSearchParams: () => mockParams,
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: MockAuthState) => unknown) => selector(mockAuthState),
}));
jest.mock('@/screens/AuthScreen', () => ({
  __esModule: true,
  default: (props: { hideGuestContinue?: boolean }) => {
    mockAuthScreenProps = props;
    return null;
  },
}));

import AuthRoute from '../auth';

beforeEach(() => {
  jest.clearAllMocks();
  mockCanGoBack = false;
  mockParams = {};
  mockAuthScreenProps = {};
});

describe('/auth route', () => {
  // The only way an anonymous session gets a real account is through this
  // modal, so it must not bounce them to Home the way a signed-in user is.
  it('stays open for an anonymous session even when returnTo is help', () => {
    mockParams = { returnTo: 'help' };
    mockAuthState = { user: { id: 'anon-user', isAnonymous: true }, isGuest: false };

    render(<AuthRoute />);

    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockBack).not.toHaveBeenCalled();
    // Guest continue would clear the session they are here to upgrade.
    expect(mockAuthScreenProps.hideGuestContinue).toBe(true);
  });

  it('redirects a signed-in user to Home', () => {
    mockAuthState = { user: { id: 'real-user', isAnonymous: false }, isGuest: false };

    render(<AuthRoute />);

    expect(mockReplace).toHaveBeenCalledWith('/(tabs)/(record)');
  });

  it('dismisses the modal back to Get Help when returnTo is help and history exists', () => {
    mockCanGoBack = true;
    mockParams = { returnTo: 'help' };
    mockAuthState = { user: { id: 'real-user', isAnonymous: false }, isGuest: false };

    render(<AuthRoute />);

    expect(mockBack).toHaveBeenCalledTimes(1);
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('replaces into Get Help when returnTo is help with no back stack', () => {
    mockCanGoBack = false;
    mockParams = { returnTo: 'help' };
    mockAuthState = { user: { id: 'real-user', isAnonymous: false }, isGuest: false };

    render(<AuthRoute />);

    expect(mockReplace).toHaveBeenCalledWith('/(account)/help');
    expect(mockBack).not.toHaveBeenCalled();
  });
});
