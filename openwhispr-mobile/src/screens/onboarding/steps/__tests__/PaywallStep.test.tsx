import { loadAffiliateOffer } from '@/lib/affiliateOffer';
jest.mock('@/lib/affiliateOffer', () => ({
  loadAffiliateOffer: jest.fn().mockResolvedValue(null),
}));
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
let mockAffiliateEnabled = false;
let mockInboundPending = false;
const mockPrepare = jest.fn();
const mockConsumeInbound = jest.fn();
jest.mock('@/lib/affiliateLink', () => ({
  getAffiliateClientConfig: () =>
    mockAffiliateEnabled ? { domain: 'sandbox.dub.link', publishableKey: 'dub_pk_TEST' } : null,
}));
jest.mock('@/store/useAffiliateStore', () => ({
  useAffiliateStore: {
    getState: () => ({
      prepare: mockPrepare,
      consumeInboundOffer: mockConsumeInbound,
      hydrate: async () => {},
      bindSession: async () => {},
      inboundOfferPending: mockInboundPending,
    }),
  },
}));
jest.mock('../TrackingPermissionStep', () => ({
  TrackingPermissionStep: ({ onComplete }: { onComplete: () => Promise<void> }) => {
    const { Button } = require('react-native');
    return <Button title="Existing tracking choice" onPress={onComplete} />;
  },
}));

jest.mock('@/lib/sentry', () => ({
  Sentry: { captureException: jest.fn(), addBreadcrumb: jest.fn() },
}));
import { Sentry } from '@/lib/sentry';
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));

const mockGoNext = jest.fn();
let mockTrackingAttempted = false;
jest.mock('@/store/useOnboardingStore', () => ({
  useOnboardingStore: (
    selector: (s: {
      goNext: () => Promise<void>;
      trackingAuthorizationRequestAttempted: boolean;
    }) => unknown,
  ) =>
    selector({
      goNext: mockGoNext,
      trackingAuthorizationRequestAttempted: mockTrackingAttempted,
    }),
  getStepProgress: () => ({ current: 1, total: 1 }),
}));

const mockRegister = jest.fn();
type MockGate = {
  isConfigured: boolean;
  requiresIdentity?: boolean;
  state: { status: string };
  register?: jest.Mock;
};
let mockGate: MockGate = { isConfigured: true, requiresIdentity: true, state: { status: 'idle' } };
jest.mock('@/hooks/useSuperwallGate', () => ({
  useSuperwallGate: () => ({ register: mockRegister, requiresIdentity: true, ...mockGate }),
}));

type MockAuthState = { user: { id: string; isAnonymous: boolean } | null; sessionCookie?: string };
let mockAuthState: MockAuthState = { user: { id: 'anon-user', isAnonymous: true } };
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: Object.assign(
    (selector: (s: MockAuthState) => unknown) => selector(mockAuthState),
    { getState: () => mockAuthState },
  ),
}));

type MockUsage = { isSubscribed: boolean; billingUserId?: string };
type MockUsageState = { usage: MockUsage | null; ownerKey: string | null; isLoading?: boolean };
const OWNER = 'user-1:cookie';
let mockUsageState: MockUsageState = { usage: null, ownerKey: null };
let mockCurrentOwnerKey: string | null = OWNER;
const mockLoad = jest.fn();
jest.mock('@/store/useUsageStore', () => ({
  useUsageStore: Object.assign(
    (selector: (s: MockUsageState) => unknown) => selector(mockUsageState),
    { getState: () => ({ ...mockUsageState, load: mockLoad }) },
  ),
  getUsageOwnerKey: () => mockCurrentOwnerKey,
}));

const BILLING_ID = 'billing-1';
const FREE: MockUsage = { isSubscribed: false, billingUserId: BILLING_ID };
const SUBSCRIBED: MockUsage = { isSubscribed: true, billingUserId: BILLING_ID };
const PRO_TITLE = 'Speak without limits.';
const PRO_HIGHLIGHT = 'Sync across your devices';

import { PAYWALL_ESCAPE_MS, PAYWALL_READY_GRACE_MS, PaywallStep } from '../PaywallStep';
import { SUPERWALL_PLACEMENTS } from '@/lib/superwall';
import { useSuperwallIdentityStore } from '@/store/useSuperwallIdentityStore';

beforeEach(() => {
  jest.clearAllMocks();
  mockTrackingAttempted = false;
  mockAffiliateEnabled = false;
  mockInboundPending = false;
  mockPrepare.mockResolvedValue(true);
  mockConsumeInbound.mockResolvedValue(false);
  jest.mocked(loadAffiliateOffer).mockResolvedValue(null);
  mockGoNext.mockResolvedValue(undefined);
  mockRegister.mockResolvedValue(true);
  mockAuthState = { user: { id: 'anon-user', isAnonymous: true } };
  mockUsageState = { usage: FREE, ownerKey: OWNER };
  mockCurrentOwnerKey = OWNER;
  mockGate = { isConfigured: true, requiresIdentity: true, state: { status: 'idle' } };
  useSuperwallIdentityStore.setState({ identifiedBillingUserId: BILLING_ID });
});

it('keeps the usual order without an inbound creator link: no early tracking step, claim or allocation', async () => {
  mockAffiliateEnabled = true;
  const screen = render(<PaywallStep />);
  await waitFor(() => expect(mockRegister).toHaveBeenCalledTimes(1));
  expect(screen.queryByText('Existing tracking choice')).toBeNull();
  expect(mockPrepare).not.toHaveBeenCalled();
  expect(loadAffiliateOffer).not.toHaveBeenCalled();
  expect(mockGoNext).toHaveBeenCalledTimes(1);
});
it('asks the existing tracking question first for an inbound creator link', async () => {
  mockAffiliateEnabled = true;
  mockInboundPending = true;
  const screen = render(<PaywallStep />);
  await waitFor(() => expect(screen.getByText('Existing tracking choice')).toBeTruthy());
  expect(mockRegister).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.press(screen.getByText('Existing tracking choice'));
  });
  expect(mockRegister).toHaveBeenCalledTimes(1);
  expect(mockGoNext).toHaveBeenCalledTimes(1);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('PaywallStep', () => {
  it('onboarding paywall waits for the Superwall identity before presenting', async () => {
    jest.useFakeTimers();
    useSuperwallIdentityStore.setState({ identifiedBillingUserId: null });

    render(<PaywallStep />);
    await act(async () => {
      jest.advanceTimersByTime(PAYWALL_READY_GRACE_MS - 100);
    });
    expect(mockRegister).not.toHaveBeenCalled();
    expect(mockGoNext).not.toHaveBeenCalled();

    await act(async () => {
      useSuperwallIdentityStore.setState({ identifiedBillingUserId: BILLING_ID });
    });
    expect(mockRegister).toHaveBeenCalledTimes(1);
  });

  it("onboarding paywall does not present from another account's identity", async () => {
    jest.useFakeTimers();
    useSuperwallIdentityStore.setState({ identifiedBillingUserId: 'previous-account' });

    render(<PaywallStep />);
    await act(async () => {
      jest.advanceTimersByTime(PAYWALL_READY_GRACE_MS);
    });

    expect(mockRegister).not.toHaveBeenCalled();
  });

  it('onboarding paywall advances without presenting when no identity arrives', async () => {
    jest.useFakeTimers();
    useSuperwallIdentityStore.setState({ identifiedBillingUserId: null });

    render(<PaywallStep />);
    await act(async () => {
      jest.advanceTimersByTime(PAYWALL_READY_GRACE_MS);
    });

    expect(mockRegister).not.toHaveBeenCalled();
    expect(mockGoNext).toHaveBeenCalledTimes(1);
    expect(Sentry.addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'superwall',
        message: 'onboarding paywall skipped: identity not ready',
        level: 'warning',
      }),
    );
  });

  it('onboarding paywall advances immediately when Superwall is disabled', async () => {
    jest.useFakeTimers();
    mockGate = { isConfigured: true, requiresIdentity: false, state: { status: 'idle' } };
    useSuperwallIdentityStore.setState({ identifiedBillingUserId: null });

    render(<PaywallStep />);
    await act(async () => {});

    expect(mockGoNext).toHaveBeenCalledTimes(1);
  });

  it('presents the onboarding placement on mount', async () => {
    render(<PaywallStep />);

    await waitFor(() => expect(mockRegister).toHaveBeenCalledTimes(1));
    expect(mockRegister.mock.calls[0][0].placement).toBe(SUPERWALL_PLACEMENTS.onboardingPaywall);
  });

  it('advances to the saved setup destination once the paywall closes', async () => {
    render(<PaywallStep />);

    await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(1));
  });

  // The property that matters most here: nothing about Superwall may strand a
  // first run. A rejected register still has to hand off to the saved setup destination.
  it('advances even when the paywall fails to present', async () => {
    mockRegister.mockRejectedValue(new Error('Superwall unavailable'));

    render(<PaywallStep />);

    await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(1));
  });

  it('offers a working escape once a paywall that never resolves has had its chance', async () => {
    jest.useFakeTimers();
    mockRegister.mockReturnValue(new Promise<boolean>(() => {}));

    const { getByText } = render(<PaywallStep />);
    await act(async () => {});
    expect(mockRegister).toHaveBeenCalledTimes(1);
    await act(async () => {
      jest.advanceTimersByTime(PAYWALL_ESCAPE_MS);
    });
    await act(async () => {
      fireEvent.press(getByText('Continue'));
    });

    expect(mockGoNext).toHaveBeenCalledTimes(1);
    expect(mockRegister.mock.calls[0][0].signal.aborted).toBe(true);
  });

  // Between register and the SDK actually presenting, the backdrop is a
  // normal-looking screen with a primary button. Tapping it would mount the
  // account step underneath a paywall that then presents on top of it.
  it('keeps Continue inert while the paywall is still being presented', async () => {
    mockRegister.mockReturnValue(new Promise<boolean>(() => {}));

    const { getByText } = render(<PaywallStep />);
    await waitFor(() => expect(mockRegister).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.press(getByText('Continue'));
    });

    expect(mockGoNext).not.toHaveBeenCalled();
  });

  it('re-enables Continue once the SDK reports the paywall failed to present', async () => {
    mockRegister.mockReturnValue(new Promise<boolean>(() => {}));
    const { getByText, rerender } = render(<PaywallStep />);
    await waitFor(() => expect(mockRegister).toHaveBeenCalledTimes(1));

    mockGate = { isConfigured: true, state: { status: 'error' } };
    rerender(<PaywallStep />);
    await act(async () => {
      fireEvent.press(getByText('Continue'));
    });

    expect(mockGoNext).toHaveBeenCalledTimes(1);
  });

  // A cold launch that resumes on this step arrives before the SDK has
  // configured; registering then is answered immediately for a
  // non-transactional placement and would skip the paywall for good.
  it('waits for the SDK to configure before presenting', async () => {
    mockGate = { isConfigured: false, state: { status: 'idle' } };

    const { rerender } = render(<PaywallStep />);
    expect(mockRegister).not.toHaveBeenCalled();

    mockGate = { isConfigured: true, state: { status: 'idle' } };
    rerender(<PaywallStep />);

    await waitFor(() => expect(mockRegister).toHaveBeenCalledTimes(1));
  });

  it('presents anyway once the readiness grace period elapses', async () => {
    jest.useFakeTimers();
    mockGate = { isConfigured: false, state: { status: 'idle' } };

    render(<PaywallStep />);
    await act(async () => {
      jest.advanceTimersByTime(PAYWALL_READY_GRACE_MS);
    });

    expect(mockRegister).toHaveBeenCalledTimes(1);
  });

  it('advances exactly once when the user also taps continue', async () => {
    let releaseRegister: (value: boolean) => void = () => {};
    mockRegister.mockReturnValue(
      new Promise<boolean>((resolve) => {
        releaseRegister = resolve;
      }),
    );

    mockGate = { isConfigured: true, state: { status: 'error' } };

    const { getByText } = render(<PaywallStep />);
    await waitFor(() => expect(mockRegister).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.press(getByText('Continue'));
    });
    releaseRegister(true);

    await waitFor(() => expect(mockGoNext).toHaveBeenCalled());
    expect(mockGoNext).toHaveBeenCalledTimes(1);
  });

  // Without a session there is no billing identity: a purchase made now could
  // not be attributed to anyone and would simply be lost.
  it('skips the paywall when there is no session to attribute a purchase to', async () => {
    mockAuthState = { user: null };

    render(<PaywallStep />);

    await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(1));
    expect(mockRegister).not.toHaveBeenCalled();
  });

  it('skips the paywall for a user who is already subscribed', async () => {
    mockUsageState = { usage: SUBSCRIBED, ownerKey: OWNER };

    render(<PaywallStep />);

    await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(1));
    expect(mockRegister).not.toHaveBeenCalled();
  });

  // Until /api/usage answers, `usage` is null, which used to read as "not
  // subscribed" and showed a paid user the offer. An unconfirmed plan skips at
  // once: holding everyone for a usage round trip costs more than a free user
  // missing this one offer, and later limit and feature paywalls still reach them.
  describe('when the plan is not confirmed', () => {
    it('advances at once, without loading usage, when usage has not loaded', async () => {
      jest.useFakeTimers();
      mockUsageState = { usage: null, ownerKey: null };

      render(<PaywallStep />);
      await act(async () => {});

      expect(mockGoNext).toHaveBeenCalledTimes(1);
      expect(mockRegister).not.toHaveBeenCalled();
      expect(mockLoad).not.toHaveBeenCalled();
    });

    it('advances when the loaded usage belongs to another account', async () => {
      mockUsageState = { usage: FREE, ownerKey: 'previous-user:cookie' };

      render(<PaywallStep />);

      await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(1));
      expect(mockRegister).not.toHaveBeenCalled();
    });

    it('advances when the session has no usage owner', async () => {
      mockCurrentOwnerKey = null;

      render(<PaywallStep />);

      await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(1));
      expect(mockRegister).not.toHaveBeenCalled();
    });

    it('does not present when usage arrives after the step has skipped', async () => {
      let releaseGoNext: () => void = () => {};
      mockGoNext.mockReturnValue(
        new Promise<void>((resolve) => {
          releaseGoNext = resolve;
        }),
      );
      mockUsageState = { usage: null, ownerKey: null };

      const { rerender, queryByText } = render(<PaywallStep />);
      mockUsageState = { usage: FREE, ownerKey: OWNER };
      rerender(<PaywallStep />);
      await act(async () => {});

      expect(mockRegister).not.toHaveBeenCalled();
      expect(queryByText(PRO_TITLE)).toBeNull();
      releaseGoNext();
    });

    it('lets the user retry when saving progress fails on the skip path', async () => {
      mockGoNext.mockRejectedValueOnce(new Error('disk full'));
      mockUsageState = { usage: null, ownerKey: null };

      const screen = render(<PaywallStep />);
      expect(await screen.findByText('Could not save progress. Try again.')).toBeTruthy();
      fireEvent.press(screen.getByText('Continue'));

      await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(2));
      expect(mockRegister).not.toHaveBeenCalled();
    });

    it('waits for an in-flight usage load after signup and presents when free', async () => {
      jest.useFakeTimers();
      mockUsageState = { usage: null, ownerKey: null, isLoading: true };

      const screen = render(<PaywallStep />);
      await act(async () => {
        jest.advanceTimersByTime(500);
      });
      expect(mockGoNext).not.toHaveBeenCalled();
      expect(mockRegister).not.toHaveBeenCalled();
      expect(screen.queryByText(PRO_TITLE)).toBeNull();

      mockUsageState = { usage: FREE, ownerKey: OWNER, isLoading: false };
      screen.rerender(<PaywallStep />);
      await waitFor(() => expect(mockRegister).toHaveBeenCalledTimes(1));
    });

    it('waits for an in-flight usage load and skips silently when subscribed', async () => {
      jest.useFakeTimers();
      mockUsageState = { usage: null, ownerKey: null, isLoading: true };

      const screen = render(<PaywallStep />);
      mockUsageState = { usage: SUBSCRIBED, ownerKey: OWNER, isLoading: false };
      screen.rerender(<PaywallStep />);

      await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(1));
      expect(mockRegister).not.toHaveBeenCalled();
      expect(screen.queryByText(PRO_TITLE)).toBeNull();
    });
  });

  // A paid or unconfirmed account must not see the Pro pitch even for the
  // frame before the step advances.
  describe('Pro copy', () => {
    it.each([
      ['usage has not loaded', { usage: null, ownerKey: null }],
      ['the account is subscribed', { usage: SUBSCRIBED, ownerKey: OWNER }],
      ['usage belongs to another account', { usage: FREE, ownerKey: 'previous-user:cookie' }],
    ])('is not rendered when %s', (_label, usageState: MockUsageState) => {
      mockGoNext.mockReturnValue(new Promise<void>(() => {}));
      mockUsageState = usageState;

      const { queryByText } = render(<PaywallStep />);

      expect(queryByText(PRO_TITLE)).toBeNull();
      expect(queryByText(PRO_HIGHLIGHT)).toBeNull();
    });

    it('is not rendered when there is no session', () => {
      mockGoNext.mockReturnValue(new Promise<void>(() => {}));
      mockAuthState = { user: null };

      const { queryByText } = render(<PaywallStep />);

      expect(queryByText(PRO_TITLE)).toBeNull();
    });

    it('is rendered for a free account while the paywall is on its way', () => {
      mockGate = { isConfigured: false, state: { status: 'idle' } };

      const { getByText } = render(<PaywallStep />);

      expect(getByText(PRO_TITLE)).toBeTruthy();
      expect(getByText(PRO_HIGHLIGHT)).toBeTruthy();
    });

    it('is withdrawn when a free account turns out to be subscribed before presenting', async () => {
      mockGate = { isConfigured: false, state: { status: 'idle' } };
      const { rerender, queryByText } = render(<PaywallStep />);

      mockUsageState = { usage: SUBSCRIBED, ownerKey: OWNER };
      rerender(<PaywallStep />);

      await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(1));
      expect(queryByText(PRO_TITLE)).toBeNull();
      expect(mockRegister).not.toHaveBeenCalled();
    });
  });

  it('does not advance after unmounting mid-presentation', async () => {
    let releaseRegister: (value: boolean) => void = () => {};
    mockRegister.mockReturnValue(
      new Promise<boolean>((resolve) => {
        releaseRegister = resolve;
      }),
    );

    const { unmount } = render(<PaywallStep />);
    unmount();
    releaseRegister(true);
    await Promise.resolve();

    expect(mockGoNext).not.toHaveBeenCalled();
  });
});

it('allows retrying continuation after a progress save fails', async () => {
  mockGoNext.mockRejectedValueOnce(
    new Error("Calling the 'setValueWithKeyAsync' function has failed"),
  );
  const screen = render(<PaywallStep />);
  expect(await screen.findByText('Could not save progress. Try again.')).toBeTruthy();
  expect(screen.queryByText(/setValueWithKeyAsync/)).toBeNull();
  fireEvent.press(screen.getByText('Continue'));
  await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(2));
  expect(mockRegister).toHaveBeenCalledTimes(1);
});

it('closing the shared paywall continues once with no second paywall or stock allocation', async () => {
  render(<PaywallStep />);
  await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(1));
  expect(mockRegister).toHaveBeenCalledTimes(1);
  expect(loadAffiliateOffer).not.toHaveBeenCalled();
});

it('seeds the shared Cloud paywall only for an explicit trusted inbound intent', async () => {
  mockAffiliateEnabled = true;
  mockInboundPending = true;
  mockConsumeInbound.mockResolvedValue(true);
  const offer = { productId: 'monthly' } as Awaited<ReturnType<typeof loadAffiliateOffer>>;
  jest.mocked(loadAffiliateOffer).mockResolvedValue(offer);
  const screen = render(<PaywallStep />);
  expect(loadAffiliateOffer).not.toHaveBeenCalled();
  const consent = await screen.findByText('Existing tracking choice');
  await act(async () => fireEvent.press(consent));
  expect(loadAffiliateOffer).toHaveBeenCalledTimes(1);
  expect(mockRegister).toHaveBeenCalledWith(expect.objectContaining({ creatorOffer: offer }));
});
it('keeps ordinary Cloud purchasing available when an inbound offer is refused', async () => {
  mockAffiliateEnabled = true;
  mockInboundPending = true;
  mockConsumeInbound.mockResolvedValue(true);
  jest.mocked(loadAffiliateOffer).mockResolvedValue(null);
  const screen = render(<PaywallStep />);
  const consent = await screen.findByText('Existing tracking choice');
  await act(async () => fireEvent.press(consent));
  expect(mockRegister).toHaveBeenCalledWith(expect.objectContaining({ creatorOffer: undefined }));
});

it('registers through the gate current after inbound preparation, not the one it started with', async () => {
  mockAffiliateEnabled = true;
  mockInboundPending = true;
  let finishPreparation!: () => void;
  mockConsumeInbound.mockReturnValue(
    new Promise<boolean>((resolve) => {
      finishPreparation = () => resolve(false);
    }),
  );
  const screen = render(<PaywallStep />);
  const consent = await screen.findByText('Existing tracking choice');
  await act(async () => fireEvent.press(consent));
  const configuredRegister = jest.fn().mockResolvedValue(true);
  mockGate = { ...mockGate, register: configuredRegister };
  screen.rerender(<PaywallStep />);
  await act(async () => finishPreparation());
  expect(configuredRegister).toHaveBeenCalledTimes(1);
  expect(mockRegister).not.toHaveBeenCalled();
});
it('lets Continue escape a slow creator preparation, which then never registers', async () => {
  jest.useFakeTimers();
  mockAffiliateEnabled = true;
  mockInboundPending = true;
  let finishPreparation!: () => void;
  mockConsumeInbound.mockReturnValue(
    new Promise<boolean>((resolve) => {
      finishPreparation = () => resolve(false);
    }),
  );
  const screen = render(<PaywallStep />);
  await act(async () => {});
  const consent = await screen.findByText('Existing tracking choice');
  await act(async () => fireEvent.press(consent));
  await act(async () => fireEvent.press(screen.getByText('Continue')));
  expect(mockGoNext).not.toHaveBeenCalled();
  await act(async () => {
    jest.advanceTimersByTime(PAYWALL_ESCAPE_MS);
  });
  await act(async () => fireEvent.press(screen.getByText('Continue')));
  expect(mockGoNext).toHaveBeenCalledTimes(1);
  await act(async () => finishPreparation());
  expect(mockRegister).not.toHaveBeenCalled();
});
it('still presents ordinary purchasing if consuming an optional inbound intent fails', async () => {
  mockAffiliateEnabled = true;
  mockInboundPending = true;
  mockConsumeInbound.mockRejectedValueOnce(new Error('storage unavailable'));
  const screen = render(<PaywallStep />);
  const consent = await screen.findByText('Existing tracking choice');
  await act(async () => fireEvent.press(consent));
  expect(mockRegister).toHaveBeenCalledWith(expect.objectContaining({ creatorOffer: undefined }));
  expect(loadAffiliateOffer).not.toHaveBeenCalled();
});

describe.each(['claim', 'offer'])('eligibility while waiting for %s', (phase) => {
  it.each([
    ['subscribed', { usage: SUBSCRIBED, ownerKey: OWNER }],
    ['owned by another session', { usage: FREE, ownerKey: 'old-session' }],
    ['unknown', { usage: null, ownerKey: null }],
  ])('skips when usage becomes %s', async (_label, nextUsage) => {
    mockAffiliateEnabled = true;
    mockInboundPending = true;
    let finishPreparation!: () => void;
    if (phase === 'claim') {
      mockConsumeInbound.mockReturnValue(
        new Promise<boolean>((resolve) => {
          finishPreparation = () => resolve(false);
        }),
      );
    } else {
      mockConsumeInbound.mockResolvedValue(true);
      jest.mocked(loadAffiliateOffer).mockReturnValue(
        new Promise((resolve) => {
          finishPreparation = () => resolve(null);
        }),
      );
    }
    const screen = render(<PaywallStep />);
    const consent = await screen.findByText('Existing tracking choice');
    await act(async () => fireEvent.press(consent));
    mockUsageState = nextUsage;
    screen.rerender(<PaywallStep />);
    await act(async () => finishPreparation());
    expect(mockRegister).not.toHaveBeenCalled();
    expect(mockGoNext).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(PRO_TITLE)).toBeNull();
  });
});
