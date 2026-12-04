import type React from 'react';
import { Pressable, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { formatClock } from '@/lib/notes/meetingCapture';

type RecordingCapsuleProps = {
  /** Small caps state: "RECORDING", "TRANSCRIBING…". */
  label: string;
  /** Red while audio is being captured, grey otherwise. */
  recordingAudio: boolean;
  /** Elapsed seconds; no clock when null. */
  seconds?: number | null;
  /** Tapping the label side. Without it that side isn't a button. */
  onPress?: () => void;
  accessibilityLabel: string;
  /** The red stop on the right. Without it there is none. */
  onStop?: () => void;
  stopAccessibilityLabel?: string;
  /** The stop button, so a screen can move VoiceOver focus to it when the capsule appears. */
  stopRef?: React.Ref<React.ComponentRef<typeof Pressable>>;
  testID?: string;
  dotTestID?: string;
};

/**
 * The floating capsule that says something is recording: a dot, a state label, the elapsed time
 * and a stop. Meetings and note dictation both use it.
 */
export function RecordingCapsule({
  label,
  recordingAudio,
  seconds = null,
  onPress,
  accessibilityLabel,
  onStop,
  stopAccessibilityLabel = 'Stop',
  stopRef,
  testID,
  dotTestID,
}: RecordingCapsuleProps): React.JSX.Element {
  const body = (
    <>
      <View
        testID={dotTestID}
        className={`h-2.5 w-2.5 rounded-full ${recordingAudio ? 'bg-systemRed' : 'bg-tertiaryLabel'}`}
      />
      <Text className="text-[12px] font-semibold tracking-wide text-secondaryLabel">{label}</Text>
      {seconds != null ? (
        <Text
          testID={testID ? `${testID}-clock` : undefined}
          className="text-[15px] font-semibold text-label"
          style={{ fontVariant: ['tabular-nums'] }}
        >
          {formatClock(seconds)}
        </Text>
      ) : null}
    </>
  );
  const bodyClass = `flex-row items-center gap-2 py-2.5 pl-4 ${onStop ? 'pr-3' : 'pr-4'}`;

  return (
    <View
      testID={testID}
      className="flex-row items-center rounded-full border border-separator bg-secondarySystemGroupedBackground shadow-sm"
      style={{ borderCurve: 'continuous' }}
    >
      {onPress ? (
        <Pressable
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          className={bodyClass}
        >
          {body}
        </Pressable>
      ) : (
        <View accessible accessibilityLabel={accessibilityLabel} className={bodyClass}>
          {body}
        </View>
      )}
      {onStop ? (
        <Pressable
          ref={stopRef}
          onPress={onStop}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={stopAccessibilityLabel}
          className="py-2.5 pl-1 pr-4"
        >
          <SystemIcon name="stop.fill" mdName="Square" size={16} color="systemRed" />
        </Pressable>
      ) : null}
    </View>
  );
}
