import { StyleSheet } from 'react-native';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';
import { getChatColorsForScheme, useThemePalette } from '@/hooks/useThemePalette';
import { useLoopValue } from './useChatMotion';

// A static ring under reduced motion: useLoopValue holds at 0, so it never turns.
export function ChatSpinner(): React.JSX.Element {
  const { palette, scheme } = useThemePalette();
  const chatColors = getChatColorsForScheme(scheme);
  const turn = useLoopValue(900, false);
  const style = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value * 360}deg` }] }));
  return (
    <Animated.View
      style={[
        styles.ring,
        { borderColor: chatColors.neutralRing, borderTopColor: palette.brandSolid },
        style,
      ]}
    />
  );
}

const styles = StyleSheet.create({
  ring: {
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 2,
  },
});
