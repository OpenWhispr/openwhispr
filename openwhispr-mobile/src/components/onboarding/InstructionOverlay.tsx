import { View } from 'react-native';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { Text } from '@/components/ui/Text';

interface InstructionOverlayProps {
  title?: string;
  steps: string[];
  /** Zero-based indices of steps already completed — rendered with a green checkmark. */
  completedIndices?: ReadonlySet<number>;
}

export function InstructionOverlay({ title, steps, completedIndices }: InstructionOverlayProps) {
  return (
    <View className="w-full overflow-hidden rounded-xl border border-separator bg-secondarySystemGroupedBackground px-4 py-4">
      {title ? (
        <Text className="mb-3 text-[12px] font-medium uppercase tracking-wide text-tertiaryLabel">
          {title}
        </Text>
      ) : null}
      <View className="gap-3">
        {steps.map((step, index) => {
          const completed = completedIndices?.has(index) ?? false;
          return (
            <View key={step} className="flex-row items-start">
              <View
                className={`mr-3 h-6 w-6 items-center justify-center rounded-full ${
                  completed ? 'bg-systemGreen' : 'bg-primary/15'
                }`}
              >
                {completed ? (
                  <SystemIcon name="checkmark" mdName="Check" size={13} color="white" />
                ) : (
                  <Text className="text-[12px] font-semibold text-primary">{index + 1}</Text>
                )}
              </View>
              <Text
                className={`flex-1 text-[15px] leading-[20px] ${
                  completed ? 'text-secondaryLabel' : 'text-label'
                }`}
              >
                {step}
              </Text>
            </View>
          );
        })}
      </View>
    </View>
  );
}
