import { useCallback, useEffect, useState } from 'react';
import { AppState, Linking, Platform, Pressable, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { GradientGlassSurface } from '@/components/ui/GradientGlassSurface';
import { isKeyboardInstalled } from '@/lib/keyboardInstallation';
import { safeHaptics } from '@/lib/utils';

// The steps on OpenWhispr's own page in Settings, which the button opens (as in onboarding).
const STEPS = ['Tap Keyboards', 'Enable OpenWhispr', 'Allow Full Access'] as const;

const CARD_SHADOW = {
  shadowColor: '#000000',
  shadowOpacity: 0.06,
  shadowRadius: 8,
  shadowOffset: { width: 0, height: 2 },
  elevation: 2,
};

/**
 * Whether this platform has an OpenWhispr keyboard to dictate in. Only iOS does; elsewhere the
 * Dictation tab records in the app.
 */
export function hasOpenWhisprKeyboard(): boolean {
  return Platform.OS === 'ios';
}

/**
 * Whether there's nothing left to set up: on iOS, whether the OpenWhispr keyboard has been
 * added, read again each time the app comes back to the front, since that's where the user adds
 * it. Always true where there is no keyboard to add (see `hasOpenWhisprKeyboard`).
 */
export function useKeyboardInstalled(): boolean {
  const read = () => !hasOpenWhisprKeyboard() || isKeyboardInstalled();
  const [installed, setInstalled] = useState(read);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') setInstalled(read());
    });
    return () => subscription.remove();
  }, []);
  return installed;
}

/** A keyboard with its mic lit, standing in for "dictate wherever you type". */
function KeyboardIllustration() {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ borderCurve: 'continuous' }}
      className="w-[250px] items-center gap-2.5 self-center rounded-[18px] bg-tertiarySystemFill px-3 pb-3 pt-3.5"
    >
      <View
        style={{ borderCurve: 'continuous' }}
        className="h-[34px] flex-row items-center self-stretch rounded-[10px] bg-secondarySystemGroupedBackground px-2.5"
      >
        <Text className="text-[13px] text-secondaryLabel">Message</Text>
        <View className="ml-0.5 h-4 w-0.5 bg-link" />
      </View>
      <View className="flex-row gap-1 self-stretch">
        {Array.from({ length: 7 }, (_, i) => (
          <View key={i} className="h-[18px] flex-1 rounded bg-secondarySystemGroupedBackground" />
        ))}
      </View>
      <View className="h-[68px] w-[68px] items-center justify-center rounded-full bg-link/15">
        <View className="h-[52px] w-[52px] items-center justify-center overflow-hidden rounded-full bg-link">
          <GradientGlassSurface shape="circle" />
          <SystemIcon name="mic.fill" mdName="Mic" size={22} color="#FFFFFF" />
        </View>
      </View>
    </View>
  );
}

/**
 * Shown on the Dictation tab until the keyboard is added: dictation happens in the keyboard,
 * so this is the one thing to set up. The button opens OpenWhispr's page in Settings, where
 * Keyboards is the first row.
 */
export function KeyboardSetupCard() {
  const openSettings = useCallback(() => {
    safeHaptics('selection');
    Linking.openSettings().catch(() => undefined);
  }, []);

  return (
    <View
      testID="keyboard-setup-card"
      style={[CARD_SHADOW, { borderCurve: 'continuous' }]}
      className="gap-3.5 rounded-[20px] border border-separator/40 bg-secondarySystemGroupedBackground px-4 pb-4 pt-[18px]"
    >
      <View className="pb-1.5 pt-3.5">
        <KeyboardIllustration />
      </View>

      <View className="gap-1.5">
        <Text
          accessibilityRole="header"
          className="text-center text-[22px] font-bold tracking-tight text-label"
        >
          Dictate in any app
        </Text>
        <Text className="text-center text-[14px] leading-5 text-secondaryLabel">
          Dictation happens in the OpenWhispr keyboard. Add it, then tap its mic wherever you type:
          Messages, Mail, Slack, anywhere.
        </Text>
      </View>

      <View className="gap-2">
        {STEPS.map((step, i) => (
          <View key={step} className="flex-row items-center gap-2.5">
            <View className="h-[22px] w-[22px] items-center justify-center rounded-full bg-link/10">
              <Text className="text-[12px] font-bold text-link">{i + 1}</Text>
            </View>
            <Text className="min-w-0 flex-1 text-[14px] text-label">{step}</Text>
          </View>
        ))}
      </View>

      <Pressable
        testID="keyboard-setup-button"
        accessibilityRole="button"
        accessibilityHint="Opens OpenWhispr in Settings"
        onPress={openSettings}
        style={({ pressed }) => ({ borderCurve: 'continuous', opacity: pressed ? 0.9 : 1 })}
        className="relative h-[50px] items-center justify-center overflow-hidden rounded-[14px] bg-link"
      >
        <GradientGlassSurface />
        <Text className="text-[16px] font-semibold text-white">Set up keyboard</Text>
      </Pressable>
    </View>
  );
}
