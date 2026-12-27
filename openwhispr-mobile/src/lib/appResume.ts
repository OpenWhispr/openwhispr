import { useHandoffStore } from '@/store/useHandoffStore';
import { useUsageStore } from '@/store/useUsageStore';

export interface ResumeDecision {
  /** Force-refresh `/api/usage`: the user just came back from the external billing portal. */
  readonly refreshUsage: boolean;
}

/**
 * Decides what a background→foreground resume should do. Extracted from
 * app/_layout.tsx so it stays unit-testable without mounting the root layout.
 *
 * Warm resume always stays on the current screen — never auto-navigating back
 * to Home — and only refreshes usage when returning from the external billing
 * portal (skipping brief keyboard handoff bounces so an in-progress Stripe
 * session isn't ended prematurely).
 */
export function resolveResumeAction(): ResumeDecision {
  const handoff = useHandoffStore.getState();
  if (handoff.isActive || handoff.isCheckingInitialUrl) {
    return { refreshUsage: false };
  }
  return { refreshUsage: useUsageStore.getState().isBillingSessionActive };
}
