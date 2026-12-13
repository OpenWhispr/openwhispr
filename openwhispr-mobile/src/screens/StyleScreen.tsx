import { View } from 'react-native';
import { TabScreenHeader } from '@/components/ui/TabScreenHeader';
import { GlassBackButton } from '@/components/ui/GlassBackButton';
import { KeyboardToneSettings } from '@/screens/KeyboardToneScreen';

/** My Style → Style: the keyboard tone picker, with a preview of what each tone writes. */
export default function StyleScreen() {
  return (
    <View className="flex-1 bg-systemBackground">
      <TabScreenHeader
        title="Style"
        left={<GlassBackButton fallbackRoute="/(tabs)/(dictionary)" />}
      />
      <KeyboardToneSettings showPreview />
    </View>
  );
}
