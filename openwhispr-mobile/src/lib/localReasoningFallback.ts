import { Alert } from 'react-native';
import { router } from 'expo-router';
import {
  clearLocalReasoningReadinessCache,
  getLocalReasoningUnavailableMessage,
} from '@/lib/localReasoning';
import { useConfigStore } from '@/store/useConfigStore';
import type { LocalReasoningReadiness } from '@/types';

type FallbackCallback = () => void | Promise<void>;

interface PromptLocalReasoningFallbackOptions {
  readiness: LocalReasoningReadiness;
  signedIn: boolean;
  onEnableLocal?: FallbackCallback;
  onUseCloudOnce?: FallbackCallback;
  // The user's own provider, when that is where this request would go instead of Cloud.
  destinationName?: string;
  /** On-Device mode keeps notes on the phone: never offer Cloud or Account sign-in. */
  localOnly?: boolean;
}

function run(callback: FallbackCallback | undefined): void {
  if (!callback) return;
  Promise.resolve(callback()).catch(() => {});
}

export function promptLocalReasoningFallback({
  readiness,
  signedIn,
  onEnableLocal,
  onUseCloudOnce,
  destinationName,
  localOnly = false,
}: PromptLocalReasoningFallbackOptions): void {
  const message = getLocalReasoningUnavailableMessage(readiness);
  const canEnableLocal = readiness.status === 'disabled' && onEnableLocal;
  // A provider takes the user's own key, so it needs no OpenWhispr account.
  const canUseCloud = !localOnly && (signedIn || !!destinationName) && onUseCloudOnce;
  const buttons = [
    { text: 'Cancel', style: 'cancel' as const },
    ...(canEnableLocal
      ? [
          {
            text: 'Enable Local AI',
            onPress: () => {
              useConfigStore
                .getState()
                .updateConfig({ appleLocalIntelligenceEnabled: true })
                .then(() => {
                  clearLocalReasoningReadinessCache();
                  run(onEnableLocal);
                })
                .catch(() => {
                  Alert.alert(
                    'Could not update setting',
                    'Try enabling Local Apple Intelligence from Account settings.',
                  );
                });
            },
          },
        ]
      : []),
    ...(localOnly
      ? []
      : canUseCloud
        ? [
            {
              text: `Use ${destinationName ?? 'Cloud'} Once`,
              onPress: () => run(onUseCloudOnce),
            },
          ]
        : [
            {
              text: 'Account',
              onPress: () => router.push('/(account)'),
            },
          ]),
  ];

  Alert.alert(
    'Local AI unavailable',
    localOnly
      ? `${message} Note Formatting is set to On-Device, so this note stays on your iPhone.`
      : canUseCloud
        ? `${message} Send this note to ${destinationName ?? 'cloud AI'} for this request instead?`
        : `${message} Sign in to use cloud AI, or try again later.`,
    buttons,
  );
}
