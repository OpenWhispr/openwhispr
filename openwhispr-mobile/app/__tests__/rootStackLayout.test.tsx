import React from 'react';
import { render } from '@testing-library/react-native';
import type { NativeStackNavigationOptions } from 'expo-router';

type ScreenProps = { name: string; options?: NativeStackNavigationOptions };

let mockStackOptions: NativeStackNavigationOptions = {};
const mockScreens: ScreenProps[] = [];

jest.mock('../../global.css', () => ({}));
jest.mock('react-native-css-interop', () => ({
  createInteropElement: jest.requireActual('react').createElement,
}));
jest.mock('expo-router', () => {
  const Stack = ({
    screenOptions,
    children,
  }: {
    screenOptions: NativeStackNavigationOptions;
    children: React.ReactNode;
  }): React.ReactNode => {
    mockStackOptions = screenOptions;
    return children;
  };
  Stack.Screen = (props: ScreenProps): null => {
    mockScreens.push(props);
    return null;
  };
  return { Stack, router: { replace: jest.fn() }, useSegments: () => [] };
});
jest.mock('expo-router/react-navigation', () => ({
  ThemeProvider: ({ children }: { children: React.ReactNode }) => children,
  DarkTheme: {},
  DefaultTheme: {},
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, right: 76, bottom: 0, left: 0 }),
}));
jest.mock('react-native-gesture-handler', () => ({
  GestureHandlerRootView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('expo-splash-screen', () => ({
  preventAutoHideAsync: jest.fn(async () => true),
  hideAsync: jest.fn(async () => true),
}));
jest.mock('expo-font', () => ({ useFonts: () => [true] }));
jest.mock('@expo-google-fonts/space-grotesk', () => ({
  SpaceGrotesk_400Regular: 'sg4',
  SpaceGrotesk_500Medium: 'sg5',
  SpaceGrotesk_600SemiBold: 'sg6',
  SpaceGrotesk_700Bold: 'sg7',
}));
jest.mock('@/lib/sentry', () => ({
  initSentry: () => undefined,
  Sentry: { wrap: (component: unknown) => component },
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
  startSharedCallImportOwnerSync: () => () => undefined,
}));
jest.mock('@/lib/sharedCallImportLink', () => ({
  consumePendingSharedImportId: () => null,
}));
jest.mock('@/lib/keyboardFullAccessProbe', () => ({
  startKeyboardFullAccessProbe: () => () => undefined,
}));
jest.mock('@/lib/appResume', () => ({ resolveResumeAction: () => ({ refreshUsage: false }) }));
jest.mock('@/lib/navigateHome', () => ({ navigateHome: () => undefined }));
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
jest.mock('@/store/useAuthStore', () => ({ useAuthStore: () => null }));
jest.mock('@/store/useConfigStore', () => ({ useConfigStore: () => null }));
jest.mock('@/store/useCustomPromptsStore', () => ({ startRetiredPromptSweep: () => undefined }));
jest.mock('@/store/useOnboardingStore', () => ({ useOnboardingStore: () => true }));
jest.mock('@/store/useUsageStore', () => ({ useUsageStore: { getState: () => ({}) } }));

import { RootStack } from '../_layout';

const resolvedOptions = (name: string): NativeStackNavigationOptions => {
  const screen = mockScreens.find((candidate) => candidate.name === name);
  if (!screen) throw new Error(`No screen named ${name}`);
  return { ...mockStackOptions, ...screen.options };
};

beforeEach(() => {
  mockScreens.length = 0;
  mockStackOptions = {};
});

describe('RootStack horizontal safe-area delegation', () => {
  it('pads index and leaves tabs, account, auth, and keyboard-full-access to handle their own side insets', () => {
    render(<RootStack colorScheme="light" />);

    expect(resolvedOptions('index').contentStyle).toMatchObject({
      paddingLeft: 0,
      paddingRight: 76,
    });

    for (const name of ['(tabs)', '(account)', 'auth', 'keyboard-full-access', 'import-call']) {
      expect(resolvedOptions(name).contentStyle).toBeUndefined();
    }
  });
});
