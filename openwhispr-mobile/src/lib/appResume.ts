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
 * portal.
 */
export function resolveResumeAction(): ResumeDecision {
  return { refreshUsage: useUsageStore.getState().isBillingSessionActive };
}
