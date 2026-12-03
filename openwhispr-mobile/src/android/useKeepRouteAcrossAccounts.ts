import { useEffect, useRef } from 'react';
import { router, useGlobalSearchParams, useSegments } from 'expo-router';
import { routeToRestore, type RestoredRoute } from './accountRoute';
import { dlog } from '@/android/lib/debugLog';

/** Home: where a rebuilt navigator starts when it keeps nothing. */
function atHome(segments: readonly string[]): boolean {
  return (
    segments.length === 0 ||
    (segments[0] === '(tabs)' && (segments[1] ?? '(record)') === '(record)')
  );
}

function onboardingDone(): boolean {
  try {
    return localStorage.getItem('android-onboarding-done') === 'true';
  } catch {
    return true;
  }
}

/**
 * Reopens a screen that holds no account data after Root rebuilds the navigator for a new
 * account (see accountRoute.ts). Home goes underneath it, so its Back still has somewhere to go.
 */
export function useKeepRouteAcrossAccounts(accountRevision: number): void {
  const segments = useSegments();
  const params = useGlobalSearchParams();
  const current = useRef<RestoredRoute | null>(null);
  const shown = useRef<readonly string[]>(segments);
  const seen = useRef(accountRevision);

  // The latest screen, read when the account changes, before the rebuilt navigator reports in.
  current.current = routeToRestore(segments, params);
  shown.current = segments;

  useEffect(() => {
    if (accountRevision === seen.current) return;
    seen.current = accountRevision;
    const target = current.current;
    if (!target) return;
    // Let the rebuilt navigator mount first.
    const timer = setTimeout(() => {
      // The rebuilt navigator can keep the screens it had (sign-in, then wherever sign-in sent
      // the person). Reopening one then stacks a second copy: a second sign-in screen sends the
      // person on twice, two recorders start two meetings. Only a navigator back at Home needs it.
      if (!atHome(shown.current)) return;
      dlog.info('auth', 'route_restore', { screen: target.pathname });
      if (onboardingDone()) router.replace('/(tabs)/(record)');
      router.push(target as never);
    }, 0);
    return () => clearTimeout(timer);
  }, [accountRevision]);
}
