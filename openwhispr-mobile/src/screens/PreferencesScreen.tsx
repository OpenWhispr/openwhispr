import React from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import { Text } from '@/components/ui/Text';
import { SettingsRow, SettingsSection } from '@/components/ui/SettingsSection';
import { SettingsScreen } from '@/components/ui/SettingsScreen';
import { SettingsSwitch } from '@/components/ui/SettingsSwitch';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useConfigStore } from '@/store/useConfigStore';
import { useConfigToggle } from '@/hooks/useConfigToggle';
import { hasOpenWhisprKeyboard } from '@/lib/keyboardPlatform';
import { DEFAULT_LANGUAGE, getLanguage } from '@/lib/languages';
import { APPEARANCE_OPTIONS, applyAppearancePreference } from '@/lib/appearance';
import { safeHaptics } from '@/lib/utils';
import type { AppearancePreference } from '@/types';

export default function PreferencesScreen() {
  const config = useConfigStore((state) => state.config);
  const updateConfig = useConfigStore((state) => state.updateConfig);
  const appearance: AppearancePreference = config?.appearance ?? 'system';
  const autoLearn = config?.autoLearnCorrections ?? true;
  const language = getLanguage(config?.preferredLanguage ?? DEFAULT_LANGUAGE);
  const handleToggleAutoLearn = useConfigToggle('autoLearnCorrections');

  const handleAppearanceChange = (next: AppearancePreference) => {
    if (next === appearance) return;
    const previous = appearance;
    safeHaptics('selection');
    applyAppearancePreference(next);
    updateConfig({ appearance: next }).catch(() => {
      applyAppearancePreference(previous);
    });
  };

  return (
    <SettingsScreen>
      <SettingsSection title="Appearance">
        <View className="gap-3 px-4 py-3.5">
          <View className="flex-row items-center gap-4">
            <View className="h-6 w-6 items-center justify-center">
              <SystemIcon name="paintbrush" mdName="Paintbrush" size={20} color="secondaryLabel" />
            </View>
            <Text className="flex-1 text-[17px] text-label">Theme</Text>
          </View>
          <SegmentedControl
            size="sm"
            value={appearance}
            onChange={handleAppearanceChange}
            options={APPEARANCE_OPTIONS.map((opt) => ({
              value: opt.value,
              label: opt.label,
              testID: `appearance-option-${opt.value}`,
            }))}
          />
        </View>
      </SettingsSection>

      <SettingsSection title="General">
        <SettingsRow
          iconStyle="line"
          icon="globe"
          mdIcon="Globe"
          title="Transcription Language"
          subtitle={language.label}
          onPress={() => router.push('/(account)/transcription-language')}
        />
        <SettingsRow
          iconStyle="line"
          icon="text.book.closed"
          mdIcon="BookText"
          title="Auto-learn from Corrections"
          description="Words you edit into a transcription are automatically added to your dictionary."
          rightElement={<SettingsSwitch value={autoLearn} onValueChange={handleToggleAutoLearn} />}
          showChevron={false}
        />
      </SettingsSection>
      {hasOpenWhisprKeyboard() ? (
        <SettingsSection>
          <SettingsRow
            iconStyle="line"
            icon="keyboard"
            mdIcon="Keyboard"
            title="Keyboard"
            description="Setup, dictation and typing"
            onPress={() => router.push('/(account)/keyboard')}
          />
        </SettingsSection>
      ) : null}
    </SettingsScreen>
  );
}
