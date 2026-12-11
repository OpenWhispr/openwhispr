import {
  consumeRecoveryDeepLink,
  useKeyboardRecoveryStore,
} from '@/store/useKeyboardRecoveryStore';

const NOW = 1_800_000_000_000;
const MINUTE_MS = 60 * 1000;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  useKeyboardRecoveryStore.setState({ deepLinkAtMs: null });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('consumeRecoveryDeepLink', () => {
  // The AuthScreen case: the link arrived while the navigator was not rendered, so
  // it has to survive the sign-in and be claimed exactly once afterwards.
  it('claims an outstanding link once and only once', () => {
    useKeyboardRecoveryStore.getState().markRecoveryDeepLink();

    expect(consumeRecoveryDeepLink()).toBe(true);
    expect(consumeRecoveryDeepLink()).toBe(false);
  });

  it('reports nothing to claim when no link arrived', () => {
    expect(consumeRecoveryDeepLink()).toBe(false);
  });

  it('survives an arbitrarily long sign-in', () => {
    useKeyboardRecoveryStore.getState().markRecoveryDeepLink();
    jest.setSystemTime(NOW + 30 * MINUTE_MS);

    expect(consumeRecoveryDeepLink()).toBe(true);
  });
});
