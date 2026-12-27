import { Redirect, useLocalSearchParams } from 'expo-router';
import { hasOpenWhisprKeyboard } from '@/lib/keyboardPlatform';

// The keyboard opens <scheme>://keyboard-settings (optionally ?screen=style); land on the
// matching Keyboard settings screen on iOS, or fall back to Record on Android.
export default function KeyboardSettings() {
  const { screen } = useLocalSearchParams<{ screen?: string }>();
  if (!hasOpenWhisprKeyboard()) {
    return <Redirect href="/(tabs)/(record)" />;
  }
  if (screen === 'style') {
    return <Redirect href="/(account)/keyboard-tone" />;
  }
  return <Redirect href="/(account)/keyboard" />;
}
