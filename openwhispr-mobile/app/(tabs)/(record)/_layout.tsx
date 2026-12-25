import { Stack } from 'expo-router';
import { customHeaderStackOptions, glassStackOptions } from '@/config/navigation';
import { useHorizontalSafeAreaStyle } from '@/components/ui/horizontalSafeArea';

export default function RecordLayout() {
  const contentStyle = useHorizontalSafeAreaStyle();
  return (
    <Stack screenOptions={{ ...glassStackOptions, contentStyle }}>
      <Stack.Screen name="index" options={customHeaderStackOptions} />
    </Stack>
  );
}
