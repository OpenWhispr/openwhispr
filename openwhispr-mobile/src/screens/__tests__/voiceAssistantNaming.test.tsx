import React from 'react';
import { render, screen } from '@testing-library/react-native';

jest.mock('expo-router', () => ({ router: { push: jest.fn() }, useFocusEffect: () => {} }));
// As the other KeyboardSettingsScreen suites: the real module reaches expo/fetch through apiClient.
jest.mock('@/lib/keyboardTranslationSync', () => ({
  keyboardCanTranslate: () => true,
  reconcileKeyboardTranslationFromAppGroup: async () => {},
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (state: unknown) => unknown) =>
    selector({ config: null, updateConfig: jest.fn() }),
}));
jest.mock('@/hooks/useConfigToggle', () => ({ useConfigToggle: () => jest.fn() }));
jest.mock('@react-native-menu/menu', () =>
  require('../../components/notes/__tests__/menuViewMock'),
);
jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: {
    setItem: jest.fn(),
    removeItem: jest.fn(),
    getDeviceModelIdentifier: () => null,
  },
}));
jest.mock('../../../modules/live-activity/src', () => ({
  LiveActivity: { isDictationModeEnabled: () => false, setDictationMode: jest.fn() },
}));
// Private mode, so the "needs Cloud" notice renders too.
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: (selector: (state: unknown) => unknown) =>
    selector({ activeMode: 'private' }),
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) =>
    selector({ user: { id: 'user', isAnonymous: false }, isGuest: false }),
}));
jest.mock('@/sync/useSyncStore', () => ({
  useSyncStore: () => ({
    status: 'idle',
    lastSyncAt: null,
    subscriptionRequired: false,
    policyBlocked: false,
  }),
}));
jest.mock('@/sync/syncEngine', () => ({ requestSync: jest.fn() }));
jest.mock('@/store/useUsageStore', () => ({
  useUsageStore: (selector: (state: unknown) => unknown) =>
    selector({ usage: null, load: jest.fn(async () => undefined) }),
}));
jest.mock('@/store/useNotesStore', () => ({
  useNotesStore: (selector: (state: unknown) => unknown) =>
    selector({
      voiceProfiles: [],
      loadVoiceProfiles: jest.fn(async () => undefined),
      deleteAllVoiceProfiles: jest.fn(async () => undefined),
    }),
}));
const mockTranscriptStoreState = {
  transcripts: [],
  isLoaded: true,
  error: null,
  loadTranscripts: jest.fn(async () => undefined),
  clearTranscripts: jest.fn(async () => undefined),
};
jest.mock('@/store/useTranscriptStore', () => ({
  useTranscriptStore: (selector: (state: unknown) => unknown) => selector(mockTranscriptStoreState),
}));
jest.mock('@/lib/alerts', () => ({ confirmDestructive: jest.fn() }));

import { DictationAgentScreen } from '../DictationAgentScreen';
import KeyboardSettingsScreen from '../KeyboardSettingsScreen';
import PrivacyDataScreen from '../PrivacyDataScreen';

// The feature is the voice assistant everywhere users meet it, matching onboarding and desktop.
it('lists the voice assistant in the Keyboard settings', () => {
  render(<KeyboardSettingsScreen />);
  expect(screen.getByText('Voice Assistant')).toBeTruthy();
  expect(screen.getByText('Have the keyboard’s wand write for you')).toBeTruthy();
  expect(screen.queryByText(/agent/i)).toBeNull();
});

it('names the voice assistant throughout its settings screen', () => {
  render(<DictationAgentScreen />);
  expect(screen.getByText('Enable Voice Assistant')).toBeTruthy();
  expect(screen.getByText('Assistant Name')).toBeTruthy();
  expect(screen.getByText(/the AI chosen for the Voice Assistant in AI Models/)).toBeTruthy();
  expect(screen.queryByText(/agent/i)).toBeNull();
});

it('names the voice assistant in Privacy & Data', () => {
  render(<PrivacyDataScreen />);
  expect(screen.getByText('Voice Assistant Context')).toBeTruthy();
  expect(screen.queryByText(/Dictation Agent/)).toBeNull();
});
