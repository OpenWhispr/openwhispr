import { useEffect, useRef, useState } from 'react';
import { StyleSheet, TextInput, View, type TextInputInstance } from 'react-native';
import { Text } from '@/components/ui/Text';
import { FormSheet } from '@/components/ui/FormSheet';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useThemePalette } from '@/hooks/useThemePalette';
import { confirmDestructive } from '@/lib/alerts';
import { AppFont } from '@/lib/fonts';
import { safeHaptics } from '@/lib/utils';
import type { Snippet } from '@/lib/snippets';

// Matches desktop's SnippetsView trigger cap.
const TRIGGER_MAX_LENGTH = 80;

type Props = {
  visible: boolean;
  onClose: () => void;
  // The snippet being edited, or null/undefined to create a new one.
  initial?: Snippet | null;
  // Lowercased triggers already in use, EXCLUDING the one being edited — for
  // case-insensitive duplicate rejection.
  existingTriggers: string[];
  onSubmit: (trigger: string, replacement: string) => void;
  // Remove the snippet being edited. Only invoked from edit mode, after confirmation.
  onDelete?: () => void;
};

export function AddSnippetSheet({
  visible,
  onClose,
  initial,
  existingTriggers,
  onSubmit,
  onDelete,
}: Props) {
  const { palette } = useThemePalette();
  const [trigger, setTrigger] = useState('');
  const [replacement, setReplacement] = useState('');
  const triggerRef = useRef<TextInputInstance>(null);
  const isEditing = !!initial;

  useEffect(() => {
    if (visible) {
      setTrigger(initial?.trigger ?? '');
      setReplacement(initial?.replacement ?? '');
      const t = setTimeout(() => triggerRef.current?.focus(), 120);
      return () => clearTimeout(t);
    }
  }, [visible, initial]);

  const trimmedTrigger = trigger.trim();
  const trimmedReplacement = replacement.trim();
  const isDuplicate = existingTriggers.includes(trimmedTrigger.toLowerCase());
  const isTooLong = trimmedTrigger.length > TRIGGER_MAX_LENGTH;
  const canSubmit =
    trimmedTrigger.length > 0 && trimmedReplacement.length > 0 && !isDuplicate && !isTooLong;

  const error = isDuplicate
    ? 'A snippet with that cue already exists.'
    : isTooLong
      ? `Cues are limited to ${TRIGGER_MAX_LENGTH} characters.`
      : null;

  const handleSubmit = () => {
    if (!canSubmit) return;
    safeHaptics('light');
    onSubmit(trimmedTrigger, trimmedReplacement);
    onClose();
  };

  // Edit mode only: confirm before deleting so a tap can't remove a snippet by mistake.
  const destructiveAction =
    isEditing && onDelete
      ? {
          label: 'Delete Snippet',
          onPress: () =>
            confirmDestructive('Delete snippet?', `"${initial?.trigger}" will be deleted.`, () => {
              safeHaptics('warning');
              onDelete();
              onClose();
            }),
        }
      : undefined;

  return (
    <FormSheet
      visible={visible}
      onClose={onClose}
      title={isEditing ? 'Edit snippet' : 'Add snippet'}
      subtitle="Say the cue while you dictate and it becomes the full text."
      submitLabel={isEditing ? 'Save' : 'Save snippet'}
      canSubmit={canSubmit}
      onSubmit={handleSubmit}
      destructiveAction={destructiveAction}
    >
      <Text className="mb-2.5 ml-1 text-[12px] font-semibold uppercase tracking-wider text-secondaryLabel">
        Cue
      </Text>
      <View
        style={{ borderCurve: 'continuous' }}
        className="rounded-xl bg-tertiarySystemFill px-3.5 py-3"
      >
        <TextInput
          ref={triggerRef}
          value={trigger}
          onChangeText={setTrigger}
          placeholder="e.g. signoff"
          placeholderTextColor={palette.textTertiary}
          maxLength={TRIGGER_MAX_LENGTH}
          returnKeyType="next"
          autoCorrect={false}
          autoCapitalize="none"
          style={[styles.input, { color: palette.textPrimary }]}
        />
      </View>

      <View
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
        className="my-3 items-center"
      >
        <SystemIcon name="arrow.down" mdName="ArrowDown" size={18} color="brand" />
      </View>
      <Text className="mb-2.5 ml-1 text-[12px] font-semibold uppercase tracking-wider text-secondaryLabel">
        Full text
      </Text>
      <View
        style={{ borderCurve: 'continuous' }}
        className="rounded-xl bg-tertiarySystemFill px-3.5 py-3"
      >
        <TextInput
          value={replacement}
          onChangeText={setReplacement}
          placeholder="e.g. Best regards, Alex"
          placeholderTextColor={palette.textTertiary}
          multiline
          style={[styles.input, styles.multiline, { color: palette.textPrimary }]}
        />
      </View>

      {error ? <Text className="mt-3 text-[12px] text-systemRed">{error}</Text> : null}
    </FormSheet>
  );
}

const styles = StyleSheet.create({
  input: {
    fontFamily: AppFont.regular,
    fontSize: 15,
    fontWeight: '400',
  },
  multiline: {
    minHeight: 72,
    textAlignVertical: 'top',
  },
});
