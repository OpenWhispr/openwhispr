import { useEffect, type ComponentType, type ReactElement } from 'react';
import { View } from 'react-native';
import { useOnboardingStore, type OnboardingStepId } from '@/store/useOnboardingStore';
import { WelcomeStep } from './steps/WelcomeStep';
import { MicrophoneStep } from './steps/MicrophoneStep';
import { KeyboardIntroStep } from './steps/KeyboardIntroStep';
import { KeyboardSwitchStep } from './steps/KeyboardSwitchStep';
import { VoiceAgentStep } from './steps/VoiceAgentStep';
import { LanguageStep } from './steps/LanguageStep';
import { PrivacyModeStep } from './steps/PrivacyModeStep';
import { PrivateDownloadStep } from './steps/PrivateDownloadStep';
import { CreateAccountStep } from './steps/CreateAccountStep';
import { TrackingPermissionStep } from './steps/TrackingPermissionStep';
import { PaywallStep } from './steps/PaywallStep';

// Exhaustive by type: adding a step id without a screen is a compile error,
// which is safer than falling back to a placeholder at runtime.
const STEP_COMPONENTS: Record<OnboardingStepId, ComponentType> = {
  welcome: WelcomeStep,
  microphone: MicrophoneStep,
  'keyboard-intro': KeyboardIntroStep,
  'keyboard-switch': KeyboardSwitchStep,
  'voice-agent': VoiceAgentStep,
  language: LanguageStep,
  'privacy-mode': PrivacyModeStep,
  'private-download': PrivateDownloadStep,
  'create-account': CreateAccountStep,
  'tracking-permission': TrackingPermissionStep,
  paywall: PaywallStep,
};

export function OnboardingFlow(): ReactElement {
  const hydrated = useOnboardingStore((s) => s.hydrated);
  const hydrate = useOnboardingStore((s) => s.hydrate);
  const currentStep = useOnboardingStore((s) => s.currentStep);

  useEffect(() => {
    if (!hydrated) {
      hydrate();
    }
  }, [hydrated, hydrate]);

  if (!hydrated) {
    return <View className="flex-1 bg-systemBackground" />;
  }

  const StepComponent = STEP_COMPONENTS[currentStep];
  return <StepComponent />;
}
