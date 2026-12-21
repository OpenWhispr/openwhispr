import { Redirect, useLocalSearchParams } from 'expo-router';

// The keyboard opens <scheme>://keyboard-settings (optionally ?screen=style); land on the
// matching Keyboard settings screen.
export default function KeyboardSettings() {
  const { screen } = useLocalSearchParams<{ screen?: string }>();
  if (screen === 'style') {
    return <Redirect href="/(account)/keyboard-tone" />;
  }
  return <Redirect href="/(account)/keyboard" />;
}
