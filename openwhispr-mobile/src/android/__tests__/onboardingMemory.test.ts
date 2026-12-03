import { hasSeenTour, onboardingDone, rememberTourSeen } from '../onboarding/onboardingMemory';

jest.mock('../../../modules/android-dictation/src', () => ({ AndroidDictation: {} }));
const mockNative: {
  hasSeenOnboardingTour?: jest.Mock;
  setOnboardingTourSeen?: jest.Mock;
} = jest.requireMock('../../../modules/android-dictation/src').AndroidDictation;

const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  },
});

describe('Android onboarding memory', () => {
  beforeEach(() => {
    store.clear();
    mockNative.hasSeenOnboardingTour = jest.fn(() => false);
    mockNative.setOnboardingTourSeen = jest.fn();
  });

  it('routes on the local done flag only', () => {
    expect(onboardingDone()).toBe(false);
    store.set('android-onboarding-done', 'true');
    expect(onboardingDone()).toBe(true);
  });

  it('counts unreadable storage as not done, so a phone never records a tour it did not see', () => {
    const getItem = jest.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    expect(onboardingDone()).toBe(false);
    getItem.mockRestore();
  });

  it('reads the backed-up tour hint from the native side', () => {
    expect(hasSeenTour()).toBe(false);
    mockNative.hasSeenOnboardingTour!.mockReturnValue(true);
    expect(hasSeenTour()).toBe(true);
  });

  it('remembers the tour through the native side', () => {
    rememberTourSeen();
    expect(mockNative.setOnboardingTourSeen).toHaveBeenCalledTimes(1);
  });

  it('shows the tour when the native side is older or fails', () => {
    delete mockNative.hasSeenOnboardingTour;
    delete mockNative.setOnboardingTourSeen;
    expect(hasSeenTour()).toBe(false);
    expect(() => rememberTourSeen()).not.toThrow();

    mockNative.hasSeenOnboardingTour = jest.fn(() => {
      throw new Error('no context');
    });
    mockNative.setOnboardingTourSeen = jest.fn(() => {
      throw new Error('no context');
    });
    expect(hasSeenTour()).toBe(false);
    expect(() => rememberTourSeen()).not.toThrow();
  });
});
