import React, { useCallback } from 'react';
import { View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { SettingsScreen } from '@/components/ui/SettingsScreen';
import { SettingsRow, SettingsSection } from '@/components/ui/SettingsSection';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useConfigStore } from '@/store/useConfigStore';
import { useCustomPromptsStore } from '@/store/useCustomPromptsStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { KEYBOARD_TONES, DEFAULT_KEYBOARD_TONE, isToneApplicable } from '@/lib/keyboardTone';
import { setKeyboardTone } from '@/lib/keyboardToneSync';
import { resolveCustomPrompt } from '@/config/prompts/registry';
import { safeHaptics } from '@/lib/utils';
import type { KeyboardTone } from '@/types';

// One sentence as dictated, and how each tone's cleanup writes it. Shown on My Style's Style
// screen so a tone can be judged before it's picked.
const PREVIEW_SPOKEN = "hey can we move the design sync to thursday i'll send the agenda tonight";
const PREVIEW_WRITTEN: Record<KeyboardTone, string> = {
  default: "Hey, can we move the design sync to Thursday? I'll send the agenda tonight.",
  formal:
    'Hello, would it be possible to move the design sync to Thursday? I will send the agenda this evening.',
  casual: "Hey, can we push the design sync to Thursday? I'll send the agenda tonight.",
  very_casual: "hey can we push design sync to thursday? i'll send the agenda tonight",
  excited: "Hey! Can we move the design sync to Thursday? I'll send the agenda tonight!",
};

function TonePreview({ tone }: { tone: KeyboardTone }) {
  return (
    <View className="mx-4 mb-4" style={{ borderCurve: 'continuous' }}>
      <View
        style={{ borderCurve: 'continuous' }}
        className="gap-3 rounded-[14px] border border-separator bg-secondarySystemGroupedBackground px-4 py-3.5"
      >
        <View className="gap-1">
          <Text className="text-[12px] font-semibold uppercase tracking-wider text-tertiaryLabel">
            You say
          </Text>
          <Text className="text-[15px] leading-5 text-secondaryLabel">{PREVIEW_SPOKEN}</Text>
        </View>
        <View className="h-px bg-separator" />
        <View className="gap-1">
          <Text className="text-[12px] font-semibold uppercase tracking-wider text-link">
            OpenWhispr writes
          </Text>
          <Text testID="tone-preview-written" className="text-[15px] leading-5 text-label">
            {PREVIEW_WRITTEN[tone]}
          </Text>
        </View>
      </View>
    </View>
  );
}

/** The tone picker: Account → Keyboard → Keyboard Tone, and My Style → Style with a preview. */
export function KeyboardToneSettings({ showPreview = false }: { showPreview?: boolean }) {
  const config = useConfigStore((state) => state.config);
  const activeMode = useProcessingModeStore((state) => state.activeMode);

  const selected: KeyboardTone = config?.keyboardTone ?? DEFAULT_KEYBOARD_TONE;
  const applicable = isToneApplicable(activeMode, config?.cleanupEnabled);
  const hasCustomPrompt = useCustomPromptsStore(
    (state) => resolveCustomPrompt(state.customPrompts.cleanup) !== undefined,
  );
  const notice = !applicable
    ? 'Tone requires Cloud mode with Text Cleanup turned on. Your choice is saved.'
    : hasCustomPrompt
      ? "You're using a custom cleanup prompt, so tone isn't applied to your dictations. Your choice is saved and will apply if you reset the prompt to the default."
      : null;

  const onSelect = useCallback((tone: KeyboardTone): void => {
    safeHaptics('selection');
    setKeyboardTone(tone);
  }, []);

  return (
    <View className="flex-1 bg-systemBackground">
      <SettingsScreen>
        <View className="mx-4 mb-2 px-4">
          <Text className="text-[13px] text-secondaryLabel">
            Steers the wording of your keyboard dictations. Applies to keyboard dictation only, not
            personal recordings, uploaded files, or meetings.
          </Text>
        </View>

        {showPreview ? <TonePreview tone={selected} /> : null}

        {notice ? (
          <View className="mx-4 mb-3" style={{ borderCurve: 'continuous' }}>
            <View className="rounded-[14px] border border-separator bg-secondarySystemGroupedBackground px-4 py-3">
              <Text className="text-[13px] text-secondaryLabel">{notice}</Text>
            </View>
          </View>
        ) : null}

        <SettingsSection title="Tone">
          {KEYBOARD_TONES.map((tone) => (
            <SettingsRow
              key={tone.value}
              iconStyle="line"
              icon="textformat"
              mdIcon="Type"
              title={tone.label}
              description={tone.description}
              onPress={() => onSelect(tone.value)}
              selected={selected === tone.value}
              rightElement={
                selected === tone.value ? (
                  <SystemIcon name="checkmark" mdName="Check" size={18} color="systemBlue" />
                ) : undefined
              }
              showChevron={false}
            />
          ))}
        </SettingsSection>
      </SettingsScreen>
    </View>
  );
}

export default function KeyboardToneScreen() {
  return <KeyboardToneSettings />;
}
