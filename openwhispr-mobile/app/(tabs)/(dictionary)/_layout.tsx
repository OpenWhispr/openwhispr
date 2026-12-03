import { Stack } from 'expo-router';
import { customHeaderStackOptions } from '@/config/navigation';
import { useHorizontalSafeAreaStyle } from '@/components/ui/horizontalSafeArea';

export default function DictionaryLayout() {
  const contentStyle = useHorizontalSafeAreaStyle();
  return (
    <Stack screenOptions={{ ...customHeaderStackOptions, contentStyle }}>
      <Stack.Screen name="index" />
    </Stack>
  );
}
