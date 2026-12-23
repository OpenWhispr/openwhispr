import { View } from 'react-native';
import { Text } from '@/components/ui/Text';

interface InstructionOverlayProps {
  title?: string;
  steps: string[];
}

export function InstructionOverlay({ title, steps }: InstructionOverlayProps) {
  return (
    <View className="w-full overflow-hidden rounded-xl border border-separator bg-secondarySystemGroupedBackground px-4 py-4">
      {title ? (
        <Text className="mb-3 text-[12px] font-medium uppercase tracking-wide text-tertiaryLabel">
          {title}
        </Text>
      ) : null}
      <View className="gap-3">
        {steps.map((step, index) => (
          <View key={step} className="flex-row items-start">
            <View className="mr-3 h-6 w-6 items-center justify-center rounded-full bg-primary/15">
              <Text className="text-[12px] font-semibold text-primary">{index + 1}</Text>
            </View>
            <Text className="flex-1 text-[15px] leading-[20px] text-label">{step}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}
