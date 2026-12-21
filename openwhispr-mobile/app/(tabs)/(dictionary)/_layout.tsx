import { Stack } from 'expo-router';
import { customHeaderStackOptions } from '@/config/navigation';
import { useHorizontalSafeAreaStyle } from '@/components/ui/horizontalSafeArea';

export default function DictionaryLayout() {
  const contentStyle = useHorizontalSafeAreaStyle();
  return (
    <Stack screenOptions={{ ...customHeaderStackOptions, contentStyle }}>
      <Stack.Screen name="index" />
      <Stack.Screen name="dictionary" />
      <Stack.Screen name="snippets" />
      {/* Disable iOS 26+ full-screen pop so horizontal tone slider drags never trigger back navigation; left-edge swipe still works. */}
      <Stack.Screen name="style" options={{ fullScreenGestureEnabled: false }} />
    </Stack>
  );
}
