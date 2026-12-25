import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo, Alert } from 'react-native';
import { useUsageStore } from '@/store/useUsageStore';
import { useConfigStore } from '@/store/useConfigStore';
import { requestSync } from '@/sync/syncEngine';
import { requestRuntime } from '@/android/settings/permissions';
import { MicrophoneRow } from '@/android/settings/MicrophoneRow';
import SettingsScreen from '../AccountScreen.android';

const mockPush = jest.fn();
const mockRegister = jest.fn(() => Promise.resolve(true));
let mockBillingStatus: Record<string, string> = {};
jest.mock('@/hooks/useSuperwallGate', () => ({
  useSuperwallGate: () => ({ register: mockRegister }),
}));
jest.mock('@/android/shared/hooks/useSuperwallGate', () =>
  jest.requireMock('@/hooks/useSuperwallGate'),
);
jest.mock('@/android/billing', () => ({
  useAndroidBillingStatus: { getState: () => ({ accounts: mockBillingStatus }) },
}));
const mockSignOut = jest.fn();
let mockUser: { id: string; name?: string; email?: string; isAnonymous: boolean } | null;
jest.mock('@/store/useGoogleCalendarStore', () => {
  const state = { accounts: [], load: async () => undefined };
  return { useGoogleCalendarStore: (select: (value: unknown) => unknown) => select(state) };
});
jest.mock('@/android/shared/store/useGoogleCalendarStore', () =>
  jest.requireMock('@/store/useGoogleCalendarStore'),
);
jest.mock('@/android/calendar/connect', () => ({ needsReconnect: () => false }));
jest.mock('@/android/navigationBar', () => ({
  useNavigationBar: () => ({ buttons: true, inset: 0 }),
  useNavigationBarCanvas: () => undefined,
}));
jest.mock('expo-router', () => ({
  router: { push: (...args: unknown[]) => mockPush(...args), canGoBack: () => true },
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('@/android/strings', () => ({
  __esModule: true,
  default: { addResourceBundle: jest.fn(), t: (key: string) => key },
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
const mockSetMicrophone = jest.fn();
const mockTestMicrophone = jest.fn();
const mockUsb = jest.fn();
const mockCancelMic = jest.fn();
jest.mock('../../../modules/android-dictation/src', () => ({
  AndroidDictation: {
    getDictationMicrophone: () => 'default',
    getUsbMicrophone: () => mockUsb(),
    setDictationMicrophone: (input: string) => mockSetMicrophone(input),
    checkMicrophone: () => mockTestMicrophone(),
    cancelMicrophoneCheck: () => mockCancelMic(),
    getStatus: () => ({ overlay: true }),
    setEnabled: jest.fn(),
    openSettings: jest.fn(),
  },
}));
jest.mock('expo-sqlite/localStorage/install', () => ({}));
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
jest.mock('@/android/models', () => ({
  ANDROID_MODELS: {},
  modelReady: async () => true,
  useModelDownloads: () => ({}),
}));
jest.mock('@/android/settings/permissions', () => ({
  usePermissions: () => ({ status: { enabled: false }, offCount: 1, refresh: jest.fn() }),
  requestRuntime: jest.fn(async () => true),
}));
jest.mock('@/android/settings/BubbleAssistantScreen', () => ({ GlyphTile: () => null }));
jest.mock('@/android/settings/bubbleAppearance', () => ({
  useBubbleLook: (selector: (state: { opacity: number }) => unknown) => selector({ opacity: 0.8 }),
  applyBubbleLook: jest.fn(),
  sizeLabel: () => 'medium',
  useBubbleAssistant: (selector: (state: { on: boolean }) => unknown) => selector({ on: true }),
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: object) => unknown) =>
    selector({ user: mockUser, isGuest: false, signOut: mockSignOut }),
}));
jest.mock('@/android/store/useAuthStore', () => jest.requireMock('@/store/useAuthStore'));
jest.mock('@/lib/accountAccess', () => ({
  requiresRealAccount: (user: { isAnonymous?: boolean } | null) => !user || user.isAnonymous,
}));
jest.mock('@/android/lib/accountAccess', () => jest.requireMock('@/lib/accountAccess'));
jest.mock('@/store/useUsageStore', () => ({
  useUsageStore: require('zustand').create(() => ({
    usage: null,
    load: jest.fn(async () => undefined),
  })),
}));
jest.mock('@/android/store/useUsageStore', () => jest.requireMock('@/store/useUsageStore'));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: require('zustand').create(() => ({ config: {}, error: null })),
}));
jest.mock('@/android/store/useConfigStore', () => jest.requireMock('@/store/useConfigStore'));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: (selector: (state: { activeMode: string }) => unknown) =>
    selector({ activeMode: 'cloud' }),
}));
jest.mock('@/android/shared/store/useProcessingModeStore', () =>
  jest.requireMock('@/store/useProcessingModeStore'),
);
jest.mock('@/sync/useSyncStore', () => ({
  useSyncStore: () => ({
    status: 'idle',
    lastSyncAt: null,
    policyBlocked: false,
    subscriptionRequired: false,
  }),
}));
jest.mock('@/android/shared/sync/useSyncStore', () => jest.requireMock('@/sync/useSyncStore'));
jest.mock('@/sync/syncEngine', () => ({ requestSync: jest.fn(async () => undefined) }));
jest.mock('@/android/sync/syncEngine', () => jest.requireMock('@/sync/syncEngine'));
jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));
jest.mock('@/android/shared/lib/utils', () => jest.requireMock('@/lib/utils'));

const updateConfig = jest.fn(async (change: object) => {
  useConfigStore.setState((state) => ({ config: { ...state.config!, ...change } }));
});
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(new Promise(() => {}));
  mockUser = { id: 'a', name: 'Alex Morgan', email: 'alex@example.com', isAnonymous: false };
  useUsageStore.setState({ usage: null });
  useConfigStore.setState({ config: {}, error: null, updateConfig } as never);
});

const usage = (change: object) =>
  ({
    wordsUsed: 1,
    wordsRemaining: 1999,
    limit: 2000,
    isSubscribed: false,
    isTrial: false,
    ...change,
  }) as never;

it('never shows an unknown plan as Free', () => {
  render(<SettingsScreen />);
  expect(useUsageStore.getState().load).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('free')).toBeNull();
  expect(screen.queryByText('cloudWordsThisWeek')).toBeNull();
  act(() => useUsageStore.setState({ usage: usage({ isSubscribed: true }) }));
  expect(screen.getAllByText('pro').length).toBeGreaterThan(0);
  expect(screen.getByText('unlimited')).toBeTruthy();
  expect(screen.queryByText('goUnlimited')).toBeNull();
});

it('shows this week’s words for a free plan', () => {
  useUsageStore.setState({ usage: usage({}) });
  render(<SettingsScreen />);
  expect(screen.getByText('1 / 2,000')).toBeTruthy();
  // The meter never says how many are left; the plan row carries only its tag.
  expect(screen.queryByText('wordsLeft')).toBeNull();
  expect(screen.getByText('goUnlimited')).toBeTruthy();
  expect(screen.queryByText('settingsPlanBody')).toBeNull();
});

it('Go unlimited opens Plan & billing, not a paywall, while a purchase is on its way', () => {
  mockBillingStatus = { 'billing-a': 'access-pending' };
  useUsageStore.setState({ usage: usage({ billingUserId: 'billing-a' }) });
  render(<SettingsScreen />);
  fireEvent.press(screen.getByText('goUnlimited'));
  expect(mockPush).toHaveBeenCalledWith('/android-pro');
  expect(mockRegister).not.toHaveBeenCalled();
});

it('Go unlimited opens the paywall when no purchase is waiting', () => {
  mockBillingStatus = {};
  useUsageStore.setState({ usage: usage({ billingUserId: 'billing-a' }) });
  render(<SettingsScreen />);
  fireEvent.press(screen.getByText('goUnlimited'));
  expect(mockRegister).toHaveBeenCalledWith(
    expect.objectContaining({ placement: 'account_billing_open' }),
  );
});

it('says how many permissions are still off', () => {
  render(<SettingsScreen />);
  expect(screen.getByText('toTurnOn')).toBeTruthy();
});

it('keeps mic choices local and only tests the input when asked', async () => {
  mockUsb.mockReturnValue('Rokid Max');
  mockTestMicrophone.mockResolvedValue({ device: 'Rokid Max', signal: 'silent' });
  render(<SettingsScreen />);
  fireEvent.press(screen.getByText('defaultMic'));
  fireEvent.press(screen.getByText('usbMic'));
  expect(mockSetMicrophone).toHaveBeenCalledWith('usb');
  expect(mockTestMicrophone).not.toHaveBeenCalled();
  await act(async () => fireEvent.press(screen.getByText('micTest')));
  expect(screen.getByText(/Rokid Max.*micSilent/)).toBeTruthy();
  fireEvent.press(screen.getByText('defaultMic'));
  expect(mockSetMicrophone).toHaveBeenLastCalledWith('default');
  expect(screen.queryByText(/micSilent/)).toBeNull();
  expect(updateConfig).not.toHaveBeenCalled();
});

it('shows a disconnected USB input and cancels a running check on close', async () => {
  mockUsb.mockReturnValue(null);
  mockTestMicrophone.mockReturnValue(new Promise(() => {}));
  render(<SettingsScreen />);
  fireEvent.press(screen.getByText('defaultMic'));
  expect(screen.getByText('usbMissing')).toBeTruthy();
  await act(async () => {
    fireEvent.press(screen.getByText('micTest'));
  });
  expect(screen.getByText('micTesting')).toBeTruthy();
  fireEvent.press(screen.getByText('done'));
  expect(mockCancelMic).toHaveBeenCalled();
  expect(mockSetMicrophone).not.toHaveBeenCalled();
});

it('lets Home switch to the phone mic without prompting or starting capture', async () => {
  mockUsb.mockReturnValue('USB input');
  render(<MicrophoneRow home />);
  fireEvent.press(screen.getByText('defaultMic'));
  fireEvent.press(screen.getByText('phoneMic'));
  expect(mockSetMicrophone).toHaveBeenCalledWith('phone');
  expect(requestRuntime).not.toHaveBeenCalled();
  jest.mocked(requestRuntime).mockResolvedValueOnce(false);
  await act(async () => fireEvent.press(screen.getByText('micTest')));
  expect(screen.getByText('micOffBody')).toBeTruthy();
  expect(mockTestMicrophone).not.toHaveBeenCalled();
});

it('does not start a test if the sheet closes during a permission prompt', async () => {
  let grant!: (value: boolean) => void;
  jest.mocked(requestRuntime).mockReturnValueOnce(new Promise((resolve) => (grant = resolve)));
  render(<MicrophoneRow home />);
  fireEvent.press(screen.getByText('defaultMic'));
  fireEvent.press(screen.getByText('micTest'));
  fireEvent.press(screen.getByText('done'));
  await act(async () => grant(true));
  expect(mockTestMicrophone).not.toHaveBeenCalled();
});

it('asks a signed-out person to sign in before backing up', () => {
  mockUser = null;
  render(<SettingsScreen />);
  expect(screen.getByText('localWorkspace')).toBeTruthy();
  fireEvent.press(screen.getByRole('switch', { name: 'cloudBackup' }));
  expect(Alert.alert).toHaveBeenCalledWith(
    'backupSignInTitle',
    'backupSignInBody',
    expect.any(Array),
  );
  expect(updateConfig).not.toHaveBeenCalled();
  expect(screen.queryByText('signOut')).toBeNull();
});

it('turns backup on and starts a sync without waiting for it', async () => {
  render(<SettingsScreen />);
  await act(async () => fireEvent.press(screen.getByRole('switch', { name: 'cloudBackup' })));
  expect(useConfigStore.getState().config?.cloudBackupEnabled).toBe(true);
  expect(requestSync).toHaveBeenCalledWith('manual');
});

it('confirms before signing out', () => {
  render(<SettingsScreen />);
  fireEvent.press(screen.getByText('signOut'));
  expect(mockSignOut).not.toHaveBeenCalled();
  const buttons = jest.mocked(Alert.alert).mock.calls.at(-1)![2]!;
  act(() => buttons.find((button) => button.style === 'destructive')!.onPress!());
  expect(mockSignOut).toHaveBeenCalledTimes(1);
});

describe('the Processing row reads where every task runs', () => {
  const everyTask = (selection: object) => ({
    dictation: selection,
    upload: selection,
    cleanup: selection,
    notes: selection,
    agent: selection,
    meeting: selection,
  });
  const openAi = { mode: 'providers', providerId: 'openai', modelId: 'gpt-4o-mini-transcribe' };
  const row = (config: object) => {
    useConfigStore.setState({ config } as never);
    render(<SettingsScreen />);
  };

  it('says On device when every task runs on the phone, though the app mode is Cloud', () => {
    row({ inference: everyTask({ mode: 'local' }) });
    expect(screen.getByText('thisPhone')).toBeTruthy();
    expect(screen.queryByText('cloudShort')).toBeNull();
  });

  it('says Cloud when every task runs on Cloud', () => {
    row({ inference: everyTask({ mode: 'openwhispr' }) });
    expect(screen.getByText('cloudShort')).toBeTruthy();
  });

  it('says Mixed when the tasks are split', () => {
    row({ inference: { ...everyTask({ mode: 'local' }), meeting: { mode: 'openwhispr' } } });
    expect(screen.getByText('mixed')).toBeTruthy();
  });

  it('names the provider when one key runs every task', () => {
    row({ inference: everyTask(openAi) });
    expect(screen.getByText('OpenAI')).toBeTruthy();
  });

  it('says Your own API key when different keys run the tasks', () => {
    row({
      inference: {
        ...everyTask(openAi),
        cleanup: { mode: 'providers', providerId: 'groq', modelId: 'llama-3.1-8b-instant' },
      },
    });
    expect(screen.getByText('ownKey')).toBeTruthy();
  });

  it('says Mixed when a key runs some tasks and Cloud the rest', () => {
    row({ inference: { ...everyTask({ mode: 'openwhispr' }), dictation: openAi } });
    expect(screen.getByText('mixed')).toBeTruthy();
  });

  it('counts an Assistant with nothing saved where it runs, never where Text cleanup is', () => {
    const { agent: _agent, ...rest } = everyTask({ mode: 'local' });
    // Dictation is on the phone, so an unsaved Assistant runs there too (PR #3541); cleanup on
    // Cloud, switched off, no longer pulls it to Cloud.
    row({ cleanupEnabled: false, inference: { ...rest, cleanup: { mode: 'openwhispr' } } });
    expect(screen.getByText('thisPhone')).toBeTruthy();
  });

  it('leaves out Text cleanup while it is switched off', () => {
    row({
      cleanupEnabled: false,
      inference: { ...everyTask({ mode: 'local' }), cleanup: { mode: 'openwhispr' } },
    });
    expect(screen.getByText('thisPhone')).toBeTruthy();
  });
});
