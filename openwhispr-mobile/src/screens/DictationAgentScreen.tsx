import React, { useCallback, useState } from 'react';
import { TextInput, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { SettingsScreen } from '@/components/ui/SettingsScreen';
import { SettingsRow, SettingsSection } from '@/components/ui/SettingsSection';
import { SettingsSwitch } from '@/components/ui/SettingsSwitch';
import { useConfigStore } from '@/store/useConfigStore';
import { useConfigToggle } from '@/hooks/useConfigToggle';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { getDictationAgentName, isDictationAgentEnabled } from '@/lib/dictationAgent';
import {
  composerContextBlock,
  dictationAgentUsesNotes,
  type ComposerContextBlock,
} from '@/services/agent/composerContext';
import { useAuthStore } from '@/store/useAuthStore';
import { safeHaptics } from '@/lib/utils';
import { useThemePalette } from '@/hooks/useThemePalette';
import { AppFont } from '@/lib/fonts';

const DEFAULT_AGENT_NAME = 'OpenWhispr';

const USE_NOTES_BLOCKED: Record<ComposerContextBlock, string> = {
  localMode: 'Not available in Local Mode.',
  chatOff: 'Turn on Chat to let your assistant use your notes and calendar.',
  chatOnDevice:
    'Not available while Chat runs on this iPhone, where your notes stay. Choose another AI for Chat in AI Models to use this.',
  signIn: 'Sign in to let your assistant use your notes and calendar.',
};

export function DictationAgentScreen(): React.JSX.Element {
  const { palette } = useThemePalette();
  const config = useConfigStore((state) => state.config);
  const updateConfig = useConfigStore((state) => state.updateConfig);
  const activeMode = useProcessingModeStore((state) => state.activeMode);
  const user = useAuthStore((state) => state.user);

  const agentSelected = !!config?.inference?.agent;
  // Bring Your Own Key skips the assistant until it has a selection of its own.
  const unavailableNotice =
    activeMode === 'providers' && !agentSelected
      ? 'Bring Your Own Key skips the voice assistant until you choose a provider for it in AI Models. Your settings are saved and apply once you do.'
      : null;
  const isAvailable = !unavailableNotice;
  const enabled = config ? isDictationAgentEnabled(config) : true;
  const shareContext = config?.dictationAgentShareContext ?? false;
  const currentName = config ? getDictationAgentName(config) : DEFAULT_AGENT_NAME;

  const [nameValue, setNameValue] = useState(currentName);

  const handleToggleEnabled = useCallback(
    (value: boolean): void => {
      safeHaptics('light');
      void updateConfig({ dictationAgentEnabled: value });
    },
    [updateConfig],
  );
  const handleToggleShareContext = useConfigToggle('dictationAgentShareContext');
  const handleToggleUseNotes = useConfigToggle('dictationAgentUseNotes');
  const usesNotes = dictationAgentUsesNotes(config, activeMode, user);
  // Where the switch can't apply, it is dimmed and says why instead of taking taps.
  const useNotesBlock = composerContextBlock(config, activeMode, user);

  const commitName = useCallback((): void => {
    const trimmed = nameValue.trim();
    // Empty or whitespace-only falls back to default — persist undefined so
    // getDictationAgentName's default kicks in rather than storing an empty string.
    const nextName = trimmed.length > 0 ? trimmed : undefined;
    safeHaptics('light');
    updateConfig({ dictationAgentName: nextName });
    setNameValue(trimmed.length > 0 ? trimmed : DEFAULT_AGENT_NAME);
  }, [nameValue, updateConfig]);

  return (
    <View className="flex-1 bg-systemBackground">
      <SettingsScreen keyboardShouldPersistTaps="handled">
        <View className="mx-4 mb-2 px-4">
          <Text className="text-[13px] text-secondaryLabel">
            Tap the wand on the OpenWhispr keyboard and say what to write, like a reply or a rewrite
            of the selected text. With OpenWhispr open in the background you can also ask a
            question, like when your next meeting is. Your assistant drafts or answers for you to
            insert, copy, regenerate or change. Saying its name while dictating gives no command. It
            runs on the AI chosen for the Voice Assistant in AI Models, whatever Dictation uses.
          </Text>
        </View>

        {unavailableNotice ? (
          <View className="mx-4 mb-3">
            <View
              className="rounded-[14px] border border-separator bg-secondarySystemGroupedBackground px-4 py-3"
              style={{ borderCurve: 'continuous' }}
            >
              <Text className="text-[13px] text-secondaryLabel">{unavailableNotice}</Text>
            </View>
          </View>
        ) : null}

        <SettingsSection>
          <SettingsRow
            iconStyle="line"
            icon="person.wave.2"
            mdIcon="UserRoundCog"
            title="Enable Voice Assistant"
            description="Use the wand on the OpenWhispr keyboard."
            rightElement={
              <SettingsSwitch
                // Shows what runs: the voice assistant is off wherever it can't run.
                value={enabled && isAvailable}
                onValueChange={handleToggleEnabled}
                disabled={!isAvailable}
              />
            }
            showChevron={false}
          />
        </SettingsSection>

        <SettingsSection title="Assistant Name">
          <View className="px-4 py-3">
            <TextInput
              value={nameValue}
              onChangeText={setNameValue}
              onBlur={commitName}
              onSubmitEditing={commitName}
              placeholder={DEFAULT_AGENT_NAME}
              placeholderTextColor={palette.textTertiary}
              autoCapitalize="words"
              autoCorrect={false}
              returnKeyType="done"
              editable={isAvailable}
              className={`text-[17px] text-label ${isAvailable ? '' : 'opacity-40'}`}
              style={{ fontFamily: AppFont.regular }}
            />
          </View>
        </SettingsSection>
        <View className="mx-4 -mt-5 mb-7 px-4">
          <Text className="text-[13px] text-secondaryLabel">
            Shown on the keyboard while you tell your assistant what to write.
          </Text>
        </View>

        <SettingsSection>
          <SettingsRow
            iconStyle="line"
            icon="text.cursor"
            mdIcon="TextCursor"
            title="Share Cursor Context"
            description="Selected text is always sent when you use the voice assistant. When on, the surrounding text near your cursor is also sent. Off by default."
            rightElement={
              <SettingsSwitch
                value={shareContext}
                onValueChange={handleToggleShareContext}
                disabled={!isAvailable}
              />
            }
            showChevron={false}
          />
          <SettingsRow
            iconStyle="line"
            icon="note.text"
            mdIcon="NotebookText"
            title="Use My Notes and Calendar"
            description={
              useNotesBlock
                ? USE_NOTES_BLOCKED[useNotesBlock]
                : 'When you ask about your schedule or something in your notes, your assistant looks up your meetings for the next week and the notes that match, and sends them with your request to the AI chosen for it. Your keyboard keeps a copy of the week’s meetings, so your schedule also works with OpenWhispr closed; notes need it open in the background. Private notes are never sent.'
            }
            rightElement={
              <SettingsSwitch
                value={usesNotes}
                onValueChange={handleToggleUseNotes}
                disabled={!isAvailable || useNotesBlock !== null}
              />
            }
            showChevron={false}
          />
        </SettingsSection>
      </SettingsScreen>
    </View>
  );
}
