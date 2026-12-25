import { AppState, Linking } from 'react-native';
import { act, renderHook } from '@testing-library/react-native';
import { REVIEW_PROMPT_DELAY_MS, useAppReviewPrompt } from '@/android/hooks/useAppReviewPrompt';
import type { Transcript, UserConfig } from '@/android/types';

const DAY = 24 * 60 * 60 * 1000;
const mockRequestReview = jest.fn(async () => undefined);
const mockIsAvailable = jest.fn(async () => true);
jest.mock('expo', () => ({
  requireOptionalNativeModule: () => ({
    isAvailableAsync: () => mockIsAvailable(),
    requestReview: () => mockRequestReview(),
  }),
}));
jest.mock('expo-application', () => ({
  getInstallationTimeAsync: async () => new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
}));
let mockMicrophoneOwner: string | null = null;
const mockBubbleListeners = new Map<string, () => void>();
jest.mock('../../../../modules/android-dictation/src', () => ({
  AndroidDictation: { getMicrophoneOwner: () => mockMicrophoneOwner },
  dictationEvents: {
    addListener: (event: string, listener: () => void) => {
      mockBubbleListeners.set(event, listener);
      return { remove: () => mockBubbleListeners.delete(event) };
    },
  },
}));
const mockPolicy = jest.fn(async () => ({ status: 'unmanaged' }));
jest.mock('@/android/shared/services/providers/ProviderPolicy', () => ({
  getProviderPolicy: () => mockPolicy(),
}));

const mockUpdateConfig = jest.fn(async (_updates: Partial<UserConfig>) => undefined);
let mockTranscripts: Transcript[] = [];
let mockConfigState: { config: UserConfig; error: string | null };
let mockUsage: { wordsRemaining: number; limit: number; isSubscribed: boolean } | null = null;
let mockSignedOutSheet = false;
type Selector = (state: unknown) => unknown;
jest.mock('@/android/store/useTranscriptStore', () => ({
  useTranscriptStore: (select: Selector) => select({ transcripts: mockTranscripts }),
}));
jest.mock('@/android/store/useConfigStore', () => ({
  useConfigStore: (select: Selector) =>
    select({ ...mockConfigState, updateConfig: mockUpdateConfig }),
}));
const mockLoadUsage = jest.fn(async () => ({ usage: mockUsage }));
jest.mock('@/android/store/useUsageStore', () => ({
  useUsageStore: (select: Selector) => select({ load: mockLoadUsage }),
}));
jest.mock('@/android/auth/endedSession', () => ({
  useEndedSession: { getState: () => ({ sheetPending: mockSignedOutSheet }) },
}));

let changeAppState: (state: 'active' | 'background') => void;
let openLink: () => void;
const quiet = { busy: false, interrupted: false };

async function settle(ms = REVIEW_PROMPT_DELAY_MS): Promise<void> {
  // Once for the install date, which starts the wait; once for the wait itself.
  await act(async () => jest.advanceTimersByTimeAsync(0));
  await act(async () => jest.advanceTimersByTimeAsync(ms));
}

function mount(initialProps = quiet) {
  return renderHook((props: typeof quiet) => useAppReviewPrompt(props), { initialProps });
}

async function reopen(): Promise<void> {
  act(() => changeAppState('background'));
  act(() => changeAppState('active'));
  await settle();
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockRequestReview.mockResolvedValue(undefined);
  mockIsAvailable.mockResolvedValue(true);
  mockPolicy.mockResolvedValue({ status: 'unmanaged' });
  mockUsage = null;
  mockSignedOutSheet = false;
  mockMicrophoneOwner = null;
  mockConfigState = { config: { defaultMode: 'cloud' }, error: null };
  mockTranscripts = Array.from({ length: 21 }, (_, index) => ({
    id: `t-${index}`,
    text: 'hello',
    createdAt: Date.now() - (index % 3) * DAY,
    updatedAt: Date.now(),
    provider: 'cloud' as const,
    requestContext: 'keyboard' as const,
  }));
  AppState.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    changeAppState = (state) => {
      AppState.currentState = state;
      listener(state);
    };
    return { remove: jest.fn() } as never;
  });
  jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(null);
  jest.spyOn(Linking, 'addEventListener').mockImplementation((_type, listener) => {
    openLink = () => listener({ url: 'https://openwhispr.com/r/abc' });
    return { remove: jest.fn() } as never;
  });
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('useAppReviewPrompt', () => {
  it('asks once and records it', async () => {
    mount();
    await settle(REVIEW_PROMPT_DELAY_MS - 1);
    expect(mockRequestReview).not.toHaveBeenCalled();
    await settle(1);
    expect(mockRequestReview).toHaveBeenCalledTimes(1);
    expect(mockUpdateConfig).toHaveBeenCalledWith({ appReviewRequestedAt: expect.any(String) });

    // Play's prompt sends the app to the background and back.
    await reopen();
    expect(mockRequestReview).toHaveBeenCalledTimes(1);
  });

  it('tries a failed request again a day later, not on every visit', async () => {
    mockRequestReview.mockRejectedValueOnce(new Error('offline'));
    mount();
    await settle();
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    await reopen();
    expect(mockRequestReview).toHaveBeenCalledTimes(1);

    jest.setSystemTime(Date.now() + DAY);
    await reopen();
    expect(mockRequestReview).toHaveBeenCalledTimes(2);
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
  });

  it('waits until Home is free', async () => {
    const { rerender } = mount({ busy: true, interrupted: false });
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
    rerender(quiet);
    await settle();
    expect(mockRequestReview).toHaveBeenCalledTimes(1);
  });

  it('skips the rest of a visit with an interruption, then asks on the next one', async () => {
    const { rerender } = mount();
    await settle(1000);
    rerender({ busy: false, interrupted: true });
    rerender(quiet);
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
    await reopen();
    expect(mockRequestReview).toHaveBeenCalledTimes(1);
  });

  it('still counts as interrupted after the file picker sends the app to the background', async () => {
    const { rerender } = mount({ busy: false, interrupted: true });
    act(() => changeAppState('background'));
    act(() => changeAppState('active'));
    rerender(quiet);
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
  });

  it('skips the visit when Home says so', async () => {
    const { result } = mount();
    await settle(1000);
    act(() => result.current());
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
  });

  it('skips a visit opened by a link', async () => {
    jest.spyOn(Linking, 'getInitialURL').mockResolvedValue('https://openwhispr.com/r/abc');
    mount();
    await settle();
    act(() => changeAppState('background'));
    act(() => openLink());
    act(() => changeAppState('active'));
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
    await reopen();
    expect(mockRequestReview).toHaveBeenCalledTimes(1);
  });

  it.each(['onOpenResult', 'onOpenPlans', 'onOpenSignIn', 'onOpenModels', 'onOpenSettings'])(
    'skips a visit the bubble opened with %s',
    async (event) => {
      mount();
      act(() => changeAppState('background'));
      act(() => mockBubbleListeners.get(event)?.());
      act(() => changeAppState('active'));
      await settle();
      expect(mockRequestReview).not.toHaveBeenCalled();
    },
  );

  it('does not ask while the microphone is in use, as in a meeting', async () => {
    mockMicrophoneOwner = 'meeting';
    mount();
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
  });

  it('does not cover the signed-out sheet', async () => {
    mockSignedOutSheet = true;
    mount();
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
  });

  it('does not ask someone low on Cloud words', async () => {
    mockUsage = { wordsRemaining: 100, limit: 2000, isSubscribed: false };
    mount();
    await settle();
    expect(mockLoadUsage).toHaveBeenCalledTimes(1);
    expect(mockRequestReview).not.toHaveBeenCalled();
  });

  it('never asks organization-managed accounts', async () => {
    mockPolicy.mockResolvedValue({ status: 'managed' });
    mount();
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
  });

  it('does nothing when settings failed to load, so it never saves over them', async () => {
    mockConfigState.error = 'unreadable';
    mount();
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it('does nothing without the Play Store', async () => {
    mockIsAvailable.mockResolvedValue(false);
    mount();
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
  });
});
