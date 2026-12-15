jest.mock('@/store/useHandoffStore', () => ({
  useHandoffStore: { getState: jest.fn() },
}));
jest.mock('@/store/useUsageStore', () => ({
  useUsageStore: { getState: jest.fn() },
}));

import { useHandoffStore } from '@/store/useHandoffStore';
import { useUsageStore } from '@/store/useUsageStore';
import { resolveResumeAction } from '../appResume';

const handoffState = useHandoffStore.getState as jest.Mock;
const usageState = useUsageStore.getState as jest.Mock;

describe('resolveResumeAction', () => {
  beforeEach(() => {
    handoffState.mockReturnValue({ isActive: false, isCheckingInitialUrl: false });
    usageState.mockReturnValue({ isBillingSessionActive: false });
  });

  it('does not refresh usage on an ordinary warm resume', () => {
    expect(resolveResumeAction()).toEqual({ refreshUsage: false });
  });

  // Returning from the external billing portal refreshes subscription changes
  // without navigating away from the current screen.
  it('refreshes usage when returning from a billing session', () => {
    usageState.mockReturnValue({ isBillingSessionActive: true });
    expect(resolveResumeAction()).toEqual({ refreshUsage: true });
  });

  // A brief keyboard handoff bounce while Stripe is still open must not
  // prematurely consume the billing session flag.
  it('skips usage refresh during a keyboard handoff bounce', () => {
    usageState.mockReturnValue({ isBillingSessionActive: true });
    handoffState.mockReturnValue({ isActive: true, isCheckingInitialUrl: false });
    expect(resolveResumeAction()).toEqual({ refreshUsage: false });

    handoffState.mockReturnValue({ isActive: false, isCheckingInitialUrl: true });
    expect(resolveResumeAction()).toEqual({ refreshUsage: false });
  });
});
