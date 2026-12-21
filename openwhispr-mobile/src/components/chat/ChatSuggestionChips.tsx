import { Animated, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { useReadableInset } from '@/components/ui/horizontalSafeArea';
import { usePressScale } from '@/hooks/useMotion';
import type { ChatSuggestion } from '@/lib/chat/chatSuggestions';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

interface ChatSuggestionChipsProps {
  suggestions: ChatSuggestion[];
  onPress: (suggestion: ChatSuggestion) => void;
  disabled: boolean;
}

function SuggestionChip({
  suggestion,
  disabled,
  onPress,
}: {
  suggestion: ChatSuggestion;
  disabled: boolean;
  onPress: (suggestion: ChatSuggestion) => void;
}): React.JSX.Element {
  const { scaleStyle, handlePressIn, handlePressOut } = usePressScale({
    pressedScale: 0.96,
    disabled,
  });
  return (
    <AnimatedPressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={() => onPress(suggestion)}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      hitSlop={2}
      className="min-h-[40px] justify-center border border-border-default bg-surface-primary px-3.5 active:opacity-80"
      style={[styles.chip, scaleStyle, disabled && styles.disabled]}
    >
      <Text numberOfLines={1} className="text-[15px] text-label" style={styles.label}>
        {suggestion.label}
      </Text>
    </AnimatedPressable>
  );
}

/**
 * Questions to ask, sitting on the composer: one scrolling row that runs off the screen's edge on
 * a phone. In a wide window (the iPhone Duo's inner display held sideways) the composer sits in
 * the readable column, where a row cut off at the column's edge looks broken, so the chips wrap.
 */
export function ChatSuggestionChips({
  suggestions,
  onPress,
  disabled,
}: ChatSuggestionChipsProps): React.JSX.Element {
  const wide = useReadableInset() > 0;
  const chips = suggestions.map((suggestion) => (
    <SuggestionChip
      key={suggestion.label}
      suggestion={suggestion}
      disabled={disabled}
      onPress={onPress}
    />
  ));

  if (wide) {
    return (
      <View testID="chat-suggestion-chips-wrapped" className="mb-2.5" style={styles.wrapped}>
        {chips}
      </View>
    );
  }
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      // A tap while typing asks the question rather than only closing the keyboard.
      keyboardShouldPersistTaps="handled"
      className="-mx-4 mb-2.5"
      contentContainerStyle={styles.content}
    >
      {chips}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: 16, gap: 8 },
  wrapped: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    borderRadius: 12,
    borderCurve: 'continuous',
  },
  // A long meeting name is cut short rather than filling the row.
  label: { maxWidth: 260 },
  disabled: { opacity: 0.4 },
});
