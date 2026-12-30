import type React from 'react';
import { TextInput, View } from 'react-native';
import { Card } from '@/components/ui/Card';
import { Text } from '@/components/ui/Text';
import { useThemePalette } from '@/hooks/useThemePalette';
import { cn } from '@/lib/utils';

interface RecordingNotesCardProps {
  value: string;
  onChangeText: (text: string) => void;
  keyboardVisible: boolean;
  className: string;
}

export function RecordingNotesCard({
  value,
  onChangeText,
  keyboardVisible,
  className,
}: RecordingNotesCardProps): React.JSX.Element {
  const { palette } = useThemePalette();
  // Leave a tappable line below the heading at accessibility sizes. While typing, give
  // the heading's space to the keyboard without moving Stop behind it.
  return (
    <Card
      className={cn(
        'flex-1 rounded-[22px] border-separator bg-secondarySystemGroupedBackground shadow-sm',
        keyboardVisible ? 'min-h-[80px]' : 'min-h-[144px]',
        className,
      )}
    >
      {keyboardVisible ? null : (
        <View className="mb-2 flex-row items-center justify-between gap-2">
          <Text
            numberOfLines={1}
            adjustsFontSizeToFit
            className="shrink text-[15px] font-semibold text-label"
          >
            Meeting notes
          </Text>
          <Text className="text-[12px] font-medium text-tertiaryLabel">Draft</Text>
        </View>
      )}
      <TextInput
        testID="meeting-raw-notes"
        accessibilityLabel="Meeting notes"
        value={value}
        onChangeText={onChangeText}
        placeholder="Jot decisions, follow-ups, or context while recording..."
        placeholderTextColor={palette.textTertiary}
        multiline
        textAlignVertical="top"
        className="flex-1 text-[16px] leading-6 text-label"
      />
    </Card>
  );
}
