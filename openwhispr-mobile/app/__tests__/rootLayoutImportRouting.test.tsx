import React from 'react';
import { render, waitFor } from '@testing-library/react-native';

const mockRouterReplace = jest.fn();
const mockNavigateHome = jest.fn();
let mockSegments: string[] = ['(tabs)', '(record)'];
let mockFontsLoaded = false;

let mockAuthState = {
  initialize: jest.fn(),
  isInitialized: false,
  user: null as { id: string } | null,
  isGuest: false,
};
let mockOnboardingState = {
  hydrate: jest.fn(async () => undefined),
  hydrated: false,
  finished: false,
};
let mockPendingSharedImportId: string | null = null;
const mockStopOwnerSync = jest.fn();
const mockStartSharedCallImportOwnerSync = jest.fn(() => mockStopOwnerSync);

jest.mock('../../global.css', () => ({}));
jest.mock('react-native-css-interop', () => ({
  createInteropElement: jest.requireActual('react').createElement,
}));
jest.mock('expo-router', () => {
  const Stack = ({ children }: { children: React.ReactNode }) => children;
  Stack.Screen = () => null;
  return {
    Stack,
    router: { replace: (...args: unknown[]) => mockRouterReplace(...args) },
    useSegments: () => mockSegments,
  };
});
jest.mock('expo-router/react-navigation', () => ({
  ThemeProvider: ({ children }: { children: React.ReactNode }) => children,
  DarkTheme: {},
  DefaultTheme: {},
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('react-native-gesture-handler', () => ({
  GestureHandlerRootView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('expo-splash-screen', () => ({
  preventAutoHideAsync: jest.fn(async () => true),
  hideAsync: jest.fn(async () => true),
}));
jest.mock('expo-font', () => ({ useFonts: () => [mockFontsLoaded] }));
jest.mock('@expo-google-fonts/space-grotesk', () => ({
  SpaceGrotesk_400Regular: 'sg4',
  SpaceGrotesk_500Medium: 'sg5',
  SpaceGrotesk_600SemiBold: 'sg6',
  SpaceGrotesk_700Bold: 'sg7',
}));
jest.mock('@/lib/sentry', () => ({
  initSentry: () => undefined,
  Sentry: { wrap: (component: unknown) => component, captureException: jest.fn() },
}));
jest.mock('@/lib/appsflyer', () => ({
  initAppsFlyer: () => undefined,
  recheckAppsFlyerTrackingAuthorization: async () => undefined,
  refreshAppsFlyerTrackingAuthorization: async () => undefined,
}));
jest.mock('@/lib/productEvents', () => ({ initProductEvents: () => undefined }));
jest.mock('@/lib/authClient', () => ({ getCachedSession: async () => null }));
jest.mock('@/lib/keyboardToneSync', () => ({ startKeyboardToneSync: () => () => undefined }));
jest.mock('@/lib/keyboardTranslationSync', () => ({
  startKeyboardTranslationSync: () => () => undefined,
}));
jest.mock('@/lib/keyboardAgentSync', () => ({ startKeyboardAgentSync: () => () => undefined }));
jest.mock('@/lib/keyboardCredentialSync', () => ({
  startKeyboardCredentialSync: () => () => undefined,
}));
jest.mock('@/lib/keyboardTypingSync', () => ({ startKeyboardTypingSync: () => () => undefined }));
jest.mock('@/lib/keyboardDirectSync', () => ({ startKeyboardDirectSync: () => () => undefined }));
jest.mock('@/lib/keyboardDirectOutbox', () => ({
  startKeyboardDirectOutbox: () => () => undefined,
}));
jest.mock('@/lib/sharedCallImport', () => ({
  isConfigHydrated: () => true,
  startSharedCallImportOutbox: () => () => undefined,
  startSharedCallImportOwnerSync: () => mockStartSharedCallImportOwnerSync(),
}));
jest.mock('@/lib/sharedCallImportLink', () => ({
  consumePendingSharedImportId: () => {
    const id = mockPendingSharedImportId;
    mockPendingSharedImportId = null;
    return id;
  },
}));
jest.mock('@/lib/keyboardFullAccessProbe', () => ({
  startKeyboardFullAccessProbe: () => () => undefined,
}));
jest.mock('@/lib/appResume', () => ({ resolveResumeAction: () => ({ refreshUsage: false }) }));
jest.mock('@/lib/navigateHome', () => ({
  navigateHome: (...args: unknown[]) => mockNavigateHome(...args),
}));
jest.mock('@/store/useKeyboardRecoveryStore', () => ({
  consumeRecoveryDeepLink: () => false,
}));
jest.mock('@/store/useGoogleCalendarStore', () => ({
  startCalendarAccountObserver: () => () => undefined,
}));
jest.mock('@/db/migrate', () => ({ runMigrations: () => undefined }));
jest.mock('@/sync/syncEngine', () => ({ initSyncTriggers: () => undefined }));
jest.mock('@/services/providers/ProviderCredentials', () => ({
  eraseProviderCredentialsFromPreviousInstall: async () => undefined,
}));
jest.mock('@/components/superwall/OpenWhisprSuperwallProvider', () => ({
  OpenWhisprSuperwallProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/notes/MeetingSessionProvider', () => ({
  MeetingSessionProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/notes/MeetingInProgressBar', () => ({ MeetingInProgressBar: () => null }));
jest.mock('@/components/features/AnimatedSplash', () => ({ AnimatedSplash: () => null }));
jest.mock('@/components/ui/PermissionAlert', () => ({ PermissionAlertMount: () => null }));
jest.mock('@/screens/AuthScreen', () => () => null);
jest.mock('@/screens/onboarding/OnboardingFlow', () => ({ OnboardingFlow: () => null }));
jest.mock('@/hooks/useKeyboardHandoff', () => ({ useKeyboardHandoff: () => undefined }));
jest.mock('@/hooks/useRevenueCatIdentity', () => ({ useRevenueCatIdentity: () => undefined }));
jest.mock('@/hooks/useAffiliateAttribution', () => ({ useAffiliateAttribution: () => undefined }));
jest.mock('@/hooks/useAnonymousOnboardingSession', () => ({
  useAnonymousOnboardingSession: () => undefined,
}));
jest.mock('@/hooks/useGuestPrivateMode', () => ({ useGuestPrivateMode: () => undefined }));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: typeof mockAuthState) => unknown) => selector(mockAuthState),
}));
jest.mock('@/store/useConfigStore', () => {
  const state = {
    config: {},
    hydrated: true,
    isLoading: false,
    loadConfig: jest.fn(async () => undefined),
  };
  const useConfigStore = (selector: (s: typeof state) => unknown) => selector(state);
  useConfigStore.getState = () => state;
  useConfigStore.subscribe = () => () => undefined;
  return { useConfigStore };
});
jest.mock('@/store/useCustomPromptsStore', () => ({ startRetiredPromptSweep: () => undefined }));
jest.mock('@/store/useOnboardingStore', () => ({
  useOnboardingStore: (selector: (state: typeof mockOnboardingState) => unknown) =>
    selector(mockOnboardingState),
}));
jest.mock('@/store/useUsageStore', () => ({ useUsageStore: { getState: () => ({}) } }));

import RootLayout from '../_layout';

beforeEach(() => {
  jest.clearAllMocks();
  mockSegments = ['(tabs)', '(record)'];
  mockFontsLoaded = false;
  mockPendingSharedImportId = null;
  mockAuthState = {
    initialize: jest.fn(),
    isInitialized: false,
    user: null,
    isGuest: false,
  };
  mockOnboardingState = {
    hydrate: jest.fn(async () => undefined),
    hydrated: false,
    finished: false,
  };
});

describe('RootLayout post-auth / onboarding call-import routing', () => {
  it('does not falsely record onboarding or fire router.replace before appReady is true', async () => {
    mockPendingSharedImportId = 'cold-start-call';
    mockAuthState = { ...mockAuthState, isInitialized: true, user: { id: 'user-1' } };
    mockOnboardingState = { ...mockOnboardingState, hydrated: false, finished: false };
    mockFontsLoaded = false;

    const { rerender, unmount } = render(<RootLayout />);
    expect(mockStartSharedCallImportOwnerSync).toHaveBeenCalledTimes(1);
    expect(mockRouterReplace).not.toHaveBeenCalled();

    // Onboarding hydration finishes for a returning user, then fonts load — appReady becomes true
    // for the first time with onboardingFinished already true.
    mockOnboardingState = { ...mockOnboardingState, hydrated: true, finished: true };
    mockFontsLoaded = true;
    rerender(<RootLayout />);

    expect(mockRouterReplace).not.toHaveBeenCalled();
    // Pending ID was not consumed prematurely by a bogus onboarding transition.
    expect(mockPendingSharedImportId).toBe('cold-start-call');

    unmount();
    expect(mockStopOwnerSync).toHaveBeenCalledTimes(1);
  });

  it('routes to /import-call with the queued id after a real onboarding completion once appReady is true', async () => {
    mockPendingSharedImportId = 'queued-call-9';
    mockFontsLoaded = true;
    mockAuthState = { ...mockAuthState, isInitialized: true, user: { id: 'user-1' } };
    mockOnboardingState = { ...mockOnboardingState, hydrated: true, finished: false };

    const { rerender } = render(<RootLayout />);
    expect(mockRouterReplace).not.toHaveBeenCalled();

    mockOnboardingState = { ...mockOnboardingState, hydrated: true, finished: true };
    rerender(<RootLayout />);

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith('/import-call?id=queued-call-9');
    });
  });

  it('routes to /import-call after interactive sign-in once appReady is true', async () => {
    mockPendingSharedImportId = 'after-auth-1';
    mockFontsLoaded = true;
    mockAuthState = { ...mockAuthState, isInitialized: true, user: null, isGuest: false };
    mockOnboardingState = { ...mockOnboardingState, hydrated: true, finished: true };

    const { rerender } = render(<RootLayout />);
    expect(mockRouterReplace).not.toHaveBeenCalled();

    mockAuthState = { ...mockAuthState, isInitialized: true, user: { id: 'user-2' } };
    rerender(<RootLayout />);

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith('/import-call?id=after-auth-1');
    });
  });

  it('replaces to the new /import-call id after Auth even when segments is already import-call', async () => {
    mockSegments = ['import-call'];
    mockPendingSharedImportId = 'call-2';
    mockFontsLoaded = true;
    mockAuthState = { ...mockAuthState, isInitialized: true, user: null, isGuest: false };
    mockOnboardingState = { ...mockOnboardingState, hydrated: true, finished: true };

    const { rerender } = render(<RootLayout />);
    expect(mockRouterReplace).not.toHaveBeenCalled();

    mockAuthState = { ...mockAuthState, isInitialized: true, user: { id: 'user-3' } };
    rerender(<RootLayout />);

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith('/import-call?id=call-2');
    });
  });
});
