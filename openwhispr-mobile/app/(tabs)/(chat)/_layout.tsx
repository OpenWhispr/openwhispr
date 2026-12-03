import { Stack } from 'expo-router';
import { customHeaderStackOptions, glassStackOptions } from '@/config/navigation';
import { useHorizontalSafeAreaStyle } from '@/components/ui/horizontalSafeArea';

export default function ChatLayout(): React.JSX.Element {
  const contentStyle = useHorizontalSafeAreaStyle();
  return (
    <Stack screenOptions={{ ...glassStackOptions, contentStyle }}>
      <Stack.Screen name="index" options={customHeaderStackOptions} />
      <Stack.Screen name="[id]" options={customHeaderStackOptions} />
      <Stack.Screen name="history" options={customHeaderStackOptions} />
      <Stack.Screen name="note/[id]" options={customHeaderStackOptions} />
      <Stack.Screen name="note/actions" options={{ title: 'Actions', headerLargeTitle: false }} />
      <Stack.Screen
        name="note/voice-enrollment"
        options={{ title: 'Voice Sample', headerLargeTitle: false }}
      />
    </Stack>
  );
}
