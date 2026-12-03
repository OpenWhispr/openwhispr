import { router } from 'expo-router';
import { Onboarding } from '@/android/Onboarding';
import { rememberTourSeen } from '@/android/onboarding/onboardingMemory';
export default function AndroidSetup() {
  return (
    <Onboarding
      onFinish={() => {
        localStorage.setItem('android-onboarding-done', 'true');
        // Auto Backup carries this, so a reinstall or a new phone skips the tour (F2).
        rememberTourSeen();
        router.replace('/(tabs)/(record)');
      }}
    />
  );
}
