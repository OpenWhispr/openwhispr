import { useEffect, useRef, useState } from 'react';
import { TextInput, type TextInputInstance } from 'react-native';
import { FormSheet } from '@/components/ui/FormSheet';
import { useThemePalette } from '@/hooks/useThemePalette';
import { AppFont } from '@/lib/fonts';
import { safeHaptics } from '@/lib/utils';
import { NOTES_BUTTON_RADIUS } from './tokens';

type NewFolderSheetProps = {
  visible: boolean;
  onClose: () => void;
  onCreate: (name: string) => void;
};

export function NewFolderSheet({ visible, onClose, onCreate }: NewFolderSheetProps) {
  const { palette } = useThemePalette();
  const inputRef = useRef<TextInputInstance>(null);
  const [name, setName] = useState('');

  useEffect(() => {
    if (!visible) return;
    setName('');
    // Slight delay so the sheet's slide-in finishes before the keyboard rises.
    const t = setTimeout(() => inputRef.current?.focus(), 220);
    return () => clearTimeout(t);
  }, [visible]);

  const trimmed = name.trim();
  const canCreate = trimmed.length > 0;

  const handleCreate = () => {
    if (!canCreate) return;
    safeHaptics('success');
    onCreate(trimmed);
    onClose();
  };

  return (
    <FormSheet
      visible={visible}
      onClose={onClose}
      title="New Folder"
      submitLabel="Create Folder"
      canSubmit={canCreate}
      onSubmit={handleCreate}
    >
      <TextInput
        ref={inputRef}
        value={name}
        onChangeText={setName}
        placeholder="Folder name"
        placeholderTextColor={palette.textTertiary}
        returnKeyType="done"
        onSubmitEditing={handleCreate}
        autoCapitalize="sentences"
        className="h-12 bg-tertiarySystemFill px-3 text-[17px] text-label"
        style={{
          borderRadius: NOTES_BUTTON_RADIUS,
          borderCurve: 'continuous',
          fontFamily: AppFont.regular,
        }}
      />
    </FormSheet>
  );
}
