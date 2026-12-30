import { StyleSheet, View } from 'react-native';
import { OpenWhisprMark } from '@/components/ui/OpenWhisprMark';
import { getChatColorsForScheme, useThemePalette } from '@/hooks/useThemePalette';

export function ChatWatermark(): React.JSX.Element {
  const { scheme } = useThemePalette();
  const chatColors = getChatColorsForScheme(scheme);
  return (
    <View
      pointerEvents="none"
      style={StyleSheet.absoluteFill}
      className="items-center justify-center"
    >
      <OpenWhisprMark size={132} color={chatColors.watermark} />
    </View>
  );
}
