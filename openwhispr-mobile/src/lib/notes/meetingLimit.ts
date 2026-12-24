import { Alert } from 'react-native';
import { SUPERWALL_PLACEMENTS } from '@/lib/superwall';

/** The API's refusal of a cloud meeting once the plan's monthly meeting hours are used up. */
export const MEETING_LIMIT_REACHED = 'MEETING_LIMIT_REACHED';

export function isMeetingLimitError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === MEETING_LIMIT_REACHED;
}

function openUpgrade(): void {
  // Loaded on the press: the realtime service reads this module and must not load the router.
  /* eslint-disable @typescript-eslint/no-var-requires */
  const { router } = require('expo-router') as typeof import('expo-router');
  /* eslint-enable @typescript-eslint/no-var-requires */
  router.push({
    pathname: '/(account)',
    params: { superwallPlacement: SUPERWALL_PLACEMENTS.accountBillingOpen },
  });
}

export function alertMeetingLimitReached(): void {
  Alert.alert(
    'Monthly meeting limit reached',
    "You've used this month's cloud meeting transcription. Upgrade to transcribe more meetings in the cloud.",
    [
      { text: 'Not now', style: 'cancel' },
      { text: 'Upgrade', onPress: openUpgrade },
    ],
  );
}
