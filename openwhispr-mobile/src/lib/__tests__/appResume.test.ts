jest.mock('@/store/useUsageStore', () => ({
  useUsageStore: { getState: jest.fn() },
}));

import { useUsageStore } from '@/store/useUsageStore';
import { resolveResumeAction } from '../appResume';

const usageState = useUsageStore.getState as jest.Mock;

describe('resolveResumeAction', () => {
  beforeEach(() => {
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
});
