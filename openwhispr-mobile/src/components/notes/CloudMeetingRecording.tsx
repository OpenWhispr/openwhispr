import { useState } from 'react';
import type React from 'react';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useHeaderHeight } from 'expo-router/react-navigation';
import { Text } from '@/components/ui/Text';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { readableColumn } from '@/components/ui/readableColumn';
import { useKeyboardHeight } from '@/hooks/useKeyboardHeight';
import { MeetingTabs, type MeetingTab } from './MeetingTabs';
import { RecordingNotesCard } from './RecordingNotesCard';
import { LiveTranscriptList } from './LiveTranscriptList';
import { CapturePausedPermissionBanner } from './CapturePausedPermissionBanner';
import type { RealtimeUtterance } from '@/services/transcription/realtimeEvents';
import type { CloudMeetingStatus } from '@/hooks/useCloudMeeting';
import {
  STATUS_LABEL,
  asSentence,
  formatClock,
  isCloudMeetingRecordingAudio,
} from '@/lib/notes/meetingCapture';

// The reason as its own sentence, when there is one, then what it means for the meeting.
const withReason = (error: string | null, consequence: string): string => {
  const reason = asSentence(error);
  return reason ? `${reason} ${consequence}` : consequence;
};

interface CloudMeetingRecordingProps {
  status: CloudMeetingStatus;
  /** Capture has started; a recorded meeting still connecting is already recording. */
  captureStarted: boolean;
  error: string | null;
  /**
   * A refused start discards any audio captured while authorization was pending.
   * The session explains the refusal in an alert.
   */
  startFailed?: boolean;
  /**
   * Audio is being written locally. Initial authorization can still be pending.
   */
  recording?: boolean;
  /** Audio the mic actually captured, so the clock stops while nothing is recorded. */
  capturedSeconds: number;
  rawNotes: string;
  onChangeRawNotes: (text: string) => void;
  utterances: RealtimeUtterance[];
  partialText: string;
  onRequestPauseNotifications?: (() => void) | null;
  onStop: () => void;
}

/**
 * Presentational cloud-meeting recording UI. A persistent status bar (status dot +
 * status + captured-audio clock) sits above a Notes / Live Transcript segmented control,
 * with a full-width Stop pinned to the bottom so it never moves between tabs. All state
 * is owned by the caller; this component only renders + reports.
 */
export function CloudMeetingRecording({
  status,
  captureStarted,
  error,
  startFailed = false,
  recording = false,
  capturedSeconds,
  rawNotes,
  onChangeRawNotes,
  utterances,
  partialText,
  onRequestPauseNotifications,
  onStop,
}: CloudMeetingRecordingProps): React.JSX.Element {
  const insets = useSafeAreaInsets();
  // The meeting-record route uses a transparent (glass) header, so content renders
  // behind it from y=0 — offset below it or the status bar overlaps the timer card.
  const headerHeight = useHeaderHeight();
  const [tab, setTab] = useState<MeetingTab>('transcript');
  const keyboardHeight = useKeyboardHeight();
  // The view fills the screen, so the keyboard covers the home-indicator inset too.
  const footerBottomPadding =
    keyboardHeight > 0 ? keyboardHeight + 12 : Math.max(insets.bottom + 16, 24);

  return (
    <View className="flex-1 bg-systemBackground">
      <View className="flex-1" style={[readableColumn, { paddingTop: headerHeight }]}>
        <ScrollView className="grow-0" alwaysBounceVertical={false} scrollsToTop={false}>
          <Card className="mx-4 mt-1 flex-row items-center gap-3 rounded-[22px] border-separator bg-secondarySystemGroupedBackground shadow-sm">
            <View
              testID="meeting-status-dot"
              className={`h-2.5 w-2.5 rounded-full ${isCloudMeetingRecordingAudio(status, captureStarted) ? 'bg-systemRed' : 'bg-tertiaryLabel'}`}
            />
            <View className="shrink">
              <Text className="text-[12px] font-semibold tracking-wide text-secondaryLabel">
                {STATUS_LABEL[status]}
              </Text>
              <Text
                numberOfLines={1}
                adjustsFontSizeToFit
                className="text-[26px] font-semibold leading-none text-label"
                style={{ fontVariant: ['tabular-nums'] }}
              >
                {formatClock(capturedSeconds)}
              </Text>
            </View>
          </Card>
          {status === 'error' && !startFailed ? (
            <Text className="mx-4 mt-2 text-[13px] text-systemRed">
              {withReason(error, 'Recording has stopped.')}
            </Text>
          ) : null}
          {status === 'recording-only' ? (
            <Text className="mx-4 mt-2 text-[13px] text-systemOrange">
              {withReason(
                error,
                'Live transcription stopped. Still recording, so the rest can be transcribed after the meeting.',
              )}
            </Text>
          ) : null}
          {status === 'interrupted' ? (
            <Text className="mx-4 mt-2 text-[13px] text-systemRed">
              The microphone was interrupted. Trying to resume…
            </Text>
          ) : null}
          {status === 'reconnecting' ? (
            <Text className="mx-4 mt-2 text-[13px] text-systemOrange">
              {recording
                ? 'Still recording. Trying to connect for live transcription…'
                : "Connection lost. Reconnecting… speech isn't being transcribed right now."}
            </Text>
          ) : null}
        </ScrollView>
        <View className="mx-4 mt-3.5">
          <MeetingTabs active={tab} onChange={setTab} />
        </View>

        {tab === 'notes' ? (
          <RecordingNotesCard
            className="mx-4 mb-2 mt-4"
            value={rawNotes}
            onChangeText={onChangeRawNotes}
            keyboardVisible={keyboardHeight > 0}
          />
        ) : (
          <View className="mx-4 mb-2 mt-4 min-h-[144px] flex-1">
            <LiveTranscriptList utterances={utterances} partialText={partialText} />
          </View>
        )}
        {onRequestPauseNotifications && keyboardHeight === 0 ? (
          <View className="mx-4 shrink">
            <CapturePausedPermissionBanner onContinue={onRequestPauseNotifications} />
          </View>
        ) : null}

        <View className="px-4 pt-2" style={{ paddingBottom: footerBottomPadding }}>
          <Button testID="meeting-stop" variant="destructive" size="lg" onPress={onStop}>
            Stop
          </Button>
        </View>
      </View>
    </View>
  );
}
