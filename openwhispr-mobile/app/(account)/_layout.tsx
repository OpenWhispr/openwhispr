import { Stack, router } from 'expo-router';
import { Pressable } from 'react-native';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { safeHaptics } from '@/lib/utils';
import { customHeaderStackOptions, glassStackOptions } from '@/config/navigation';
import { useHorizontalSafeAreaStyle } from '@/components/ui/horizontalSafeArea';
import { WORKFLOW_LABELS, parseWorkflow } from '@/lib/aiWorkflows';

// iOS 26 wraps custom header buttons in their own liquid-glass capsule, so this
// back button is a bare chevron — the native bar supplies the glass. Adding our
// own GlassBackButton here would nest a glass capsule inside the native one.
// (Custom-header screens like AccountScreen/NoteEditor use GlassBackButton
// because they render no native header to provide the glass.)
function HeaderBackButton() {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Back"
      hitSlop={12}
      onPress={() => {
        safeHaptics('selection');
        if (router.canGoBack()) {
          router.back();
        } else {
          router.replace('/(account)');
        }
      }}
      style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}
    >
      <SystemIcon name="chevron.left" mdName="ChevronLeft" size={20} color="label" />
    </Pressable>
  );
}

// Every screen here gets Back, even with nothing beneath it: the keyboard's Keyboard Settings…
// opens the Keyboard screen alone at a cold launch, and Back then goes to Account.
function renderHeaderLeft() {
  return <HeaderBackButton />;
}

export default function AccountLayout() {
  const contentStyle = useHorizontalSafeAreaStyle();
  return (
    <Stack
      screenOptions={{
        ...glassStackOptions,
        contentStyle,
        headerBackVisible: false,
        headerLeft: renderHeaderLeft,
      }}
    >
      <Stack.Screen name="index" options={customHeaderStackOptions} />
      <Stack.Screen name="profile" options={{ title: 'Profile', headerLargeTitle: false }} />
      <Stack.Screen name="referral" options={{ title: 'Referral', headerLargeTitle: false }} />
      <Stack.Screen
        name="desktop"
        options={{ title: 'On your computer', headerLargeTitle: false }}
      />
      <Stack.Screen name="ai-models" options={{ title: 'AI Models', headerLargeTitle: false }} />
      <Stack.Screen
        name="ai-workflow"
        options={({ route }) => {
          const scope = parseWorkflow((route.params as { scope?: string })?.scope);
          return { title: scope ? WORKFLOW_LABELS[scope] : '', headerLargeTitle: false };
        }}
      />
      <Stack.Screen
        name="dictation-agent"
        options={{ title: 'Voice Assistant', headerLargeTitle: false }}
      />
      <Stack.Screen
        name="keyboard-tone"
        options={{
          title: 'Tone & Style',
          headerLargeTitle: false,
          // Prevent iOS 26+ full-screen pop gesture from intercepting Tone slider drags; left-edge swipe still works.
          fullScreenGestureEnabled: false,
        }}
      />
      <Stack.Screen
        name="keyboard-translation"
        options={{ title: 'Translate Dictation', headerLargeTitle: false }}
      />
      <Stack.Screen
        name="hardware-keyboard"
        options={{ title: 'Hardware Keyboard', headerLargeTitle: false }}
      />
      <Stack.Screen
        name="cleanup-prompt"
        options={{ title: 'Cleanup Prompt', headerLargeTitle: false }}
      />
      <Stack.Screen
        name="preferences"
        options={{ title: 'Preferences', headerLargeTitle: false }}
      />
      <Stack.Screen name="keyboard" options={{ title: 'Keyboard', headerLargeTitle: false }} />
      <Stack.Screen
        name="google-calendar"
        options={{ title: 'Google Calendar', headerLargeTitle: false }}
      />
      <Stack.Screen
        name="transcription-language"
        options={{ title: 'Transcription Language', headerLargeTitle: false }}
      />
      <Stack.Screen name="privacy" options={{ title: 'Privacy & Data', headerLargeTitle: false }} />
      <Stack.Screen
        name="model-download"
        options={{ title: 'On-Device Models', headerLargeTitle: false }}
      />
      <Stack.Screen
        name="diarization-model"
        options={{ title: 'Speaker Separation', headerLargeTitle: false }}
      />
      <Stack.Screen
        name="parakeet-benchmark"
        options={{ title: 'Parakeet Benchmark', headerLargeTitle: false }}
      />
      <Stack.Screen
        name="meeting-debug"
        options={{ title: 'Meeting Debug', headerLargeTitle: false }}
      />
      <Stack.Screen
        name="licenses"
        options={{ title: 'Licenses & Attribution', headerLargeTitle: false }}
      />
      <Stack.Screen name="help" options={{ title: 'Get Help', headerLargeTitle: false }} />
    </Stack>
  );
}
