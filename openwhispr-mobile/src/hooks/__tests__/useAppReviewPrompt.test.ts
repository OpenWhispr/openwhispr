import { AppState, Linking, Platform } from 'react-native';
import { act, renderHook } from '@testing-library/react-native';
import { REVIEW_PROMPT_DELAY_MS, useAppReviewPrompt } from '@/hooks/useAppReviewPrompt';
import type { Transcript, UserConfig } from '@/types';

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
const mockPolicy = jest.fn(async () => ({ status: 'unmanaged' }));
jest.mock('@/services/providers/ProviderPolicy', () => ({
  getProviderPolicy: () => mockPolicy(),
}));

const mockUpdateConfig = jest.fn(async (_updates: Partial<UserConfig>) => undefined);
let mockTranscripts: Transcript[] = [];
let mockConfigState: { hydrated: boolean; config: UserConfig };
let mockUsage: { wordsUsed: number; limit: number; isSubscribed: boolean } | null = null;
let mockUser: { id: string } | null = null;
const mockLoadUsage = jest.fn(async () => ({ usage: mockUsage }));
let mockMeetingRecording = false;
jest.mock('@/lib/captureLease', () => ({ isCaptureLeaseHeld: () => mockMeetingRecording }));
type Selector = (state: unknown) => unknown;
jest.mock('@/store/useTranscriptStore', () => ({
  useTranscriptStore: (select: Selector) => select({ transcripts: mockTranscripts }),
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (select: Selector) =>
    select({ ...mockConfigState, updateConfig: mockUpdateConfig }),
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: (select: Selector) => select({ activeMode: 'cloud' }),
}));
jest.mock('@/store/useUsageStore', () => ({
  useUsageStore: (select: Selector) => select({ usage: mockUsage, load: mockLoadUsage }),
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (select: Selector) => select({ user: mockUser }),
}));

let changeAppState: (state: 'active' | 'background') => void;
let openLink: () => void;
const originalOS = Platform.OS;
const quiet = { busy: false, interrupted: false };

async function settle(ms = REVIEW_PROMPT_DELAY_MS): Promise<void> {
  // Once for the install date, which starts the wait; once for the wait itself.
  await act(async () => jest.advanceTimersByTimeAsync(0));
  await act(async () => jest.advanceTimersByTimeAsync(ms));
}

function mount(initialProps = quiet) {
  return renderHook((props: typeof quiet) => useAppReviewPrompt(props), { initialProps });
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  Platform.OS = 'ios';
  mockIsAvailable.mockResolvedValue(true);
  mockPolicy.mockResolvedValue({ status: 'unmanaged' });
  mockUsage = null;
  mockUser = null;
  mockMeetingRecording = false;
  mockConfigState = { hydrated: true, config: { defaultMode: 'cloud' } };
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
    openLink = () => listener({ url: 'openwhispr://keyboard-dictation' });
    return { remove: jest.fn() } as never;
  });
});

afterEach(() => {
  Platform.OS = originalOS;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('useAppReviewPrompt', () => {
  it('asks once, records it, and hides the star card', async () => {
    const { result, rerender } = mount();
    await settle(REVIEW_PROMPT_DELAY_MS - 1);
    expect(mockRequestReview).not.toHaveBeenCalled();
    await settle(1);
    expect(mockRequestReview).toHaveBeenCalledTimes(1);
    expect(mockUpdateConfig).toHaveBeenCalledWith({ appReviewRequestedAt: expect.any(String) });
    expect(result.current.hideStarCard).toBe(true);

    // Even if the save failed, this run doesn't ask again.
    rerender({ busy: true, interrupted: false });
    rerender(quiet);
    await settle();
    expect(mockRequestReview).toHaveBeenCalledTimes(1);
  });

  it('waits until Home is free', async () => {
    const { rerender } = mount({ busy: true, interrupted: false });
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
    rerender(quiet);
    await settle();
    expect(mockRequestReview).toHaveBeenCalledTimes(1);
  });

  it('skips the rest of a visit with a handoff or paywall, then asks on the next one', async () => {
    const { rerender } = mount({ busy: false, interrupted: true });
    rerender(quiet);
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();

    act(() => changeAppState('background'));
    act(() => changeAppState('active'));
    await settle();
    expect(mockRequestReview).toHaveBeenCalledTimes(1);
  });

  it('skips the visit when Home says so, such as when the file picker opens', async () => {
    const { result } = mount();
    await settle(1000);
    act(() => result.current.skipVisit());
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();

    act(() => changeAppState('background'));
    act(() => changeAppState('active'));
    await settle();
    expect(mockRequestReview).toHaveBeenCalledTimes(1);
  });

  it('does not ask when a handoff starts during the wait', async () => {
    const { rerender } = mount();
    await settle(1000);
    rerender({ busy: false, interrupted: true });
    rerender(quiet);
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
  });

  it('skips a visit opened by a link, even one that arrives before the app is active', async () => {
    jest.spyOn(Linking, 'getInitialURL').mockResolvedValue('openwhispr://keyboard-dictation');
    mount();
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();

    act(() => changeAppState('background'));
    act(() => openLink());
    act(() => changeAppState('active'));
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();

    act(() => changeAppState('background'));
    act(() => changeAppState('active'));
    await settle();
    expect(mockRequestReview).toHaveBeenCalledTimes(1);
  });

  it('does not ask while a meeting records', async () => {
    mockMeetingRecording = true;
    mount();
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
  });

  it('does not ask when the refreshed usage turns out to be near the limit', async () => {
    mockUser = { id: 'u-1' };
    mockUsage = { wordsUsed: 100, limit: 2000, isSubscribed: false };
    mockLoadUsage.mockResolvedValueOnce({
      usage: { wordsUsed: 1900, limit: 2000, isSubscribed: false },
    });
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

  it('leaves the star card alone when the prompt is unavailable, as on TestFlight', async () => {
    mockIsAvailable.mockResolvedValue(false);
    const { result } = mount();
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    expect(result.current.hideStarCard).toBe(false);
  });

  it('waits for usage and holds back near the Cloud limit', async () => {
    mockUser = { id: 'u-1' };
    const { rerender } = mount();
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
    mockUsage = { wordsUsed: 1900, limit: 2000, isSubscribed: false };
    rerender({ ...quiet });
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
    mockUsage = { wordsUsed: 100, limit: 2000, isSubscribed: false };
    rerender({ ...quiet });
    await settle();
    expect(mockRequestReview).toHaveBeenCalledTimes(1);
  });

  it('does nothing on Android', async () => {
    Platform.OS = 'android';
    const { result } = mount();
    await settle();
    expect(mockRequestReview).not.toHaveBeenCalled();
    expect(result.current.hideStarCard).toBe(false);
  });
});
