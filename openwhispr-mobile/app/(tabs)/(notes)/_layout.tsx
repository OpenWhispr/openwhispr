import { Stack } from 'expo-router';
import { customHeaderStackOptions, glassStackOptions } from '@/config/navigation';
import { useHorizontalSafeAreaStyle } from '@/components/ui/horizontalSafeArea';

// Ensures deep-linked notes (e.g. from OpenWhisprShare) always have Folders underneath for Back.
export const unstable_settings = {
  initialRouteName: 'index',
};

export default function NotesLayout() {
  const contentStyle = useHorizontalSafeAreaStyle();
  return (
    <Stack screenOptions={{ ...glassStackOptions, contentStyle }}>
      <Stack.Screen name="index" options={customHeaderStackOptions} />
      <Stack.Screen name="notes" options={customHeaderStackOptions} />
      <Stack.Screen
        name="search"
        options={{ ...customHeaderStackOptions, animation: 'fade', animationDuration: 150 }}
      />
      <Stack.Screen name="upcoming" options={customHeaderStackOptions} />
      <Stack.Screen name="[id]" options={customHeaderStackOptions} />
      <Stack.Screen name="actions" options={{ title: 'Actions', headerLargeTitle: false }} />
      <Stack.Screen
        name="meeting-record"
        options={{ title: 'Record meeting', headerLargeTitle: false }}
      />
      <Stack.Screen
        name="voice-profiles"
        options={{ title: 'Voice Profiles', headerLargeTitle: false }}
      />
      <Stack.Screen name="voice-profile" options={{ title: 'Profile', headerLargeTitle: false }} />
      <Stack.Screen
        name="voice-enrollment"
        options={{ title: 'Voice Sample', headerLargeTitle: false }}
      />
    </Stack>
  );
}
