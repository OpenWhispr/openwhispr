import { View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { GroupedList } from './GroupedList';
import { SwipeableCard, type RestoreRow } from '@/components/ui/SwipeableCard';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useThemePalette } from '@/hooks/useThemePalette';
import { formatNoteRowTime } from '@/lib/formatNoteRowTime';
import type { DateBucketKey } from '@/lib/groupNotesByDate';
import {
  NOTE_ROW_STATUS_BADGES,
  noteRowPreview,
  noteRowStatus,
  type NoteRowStatusTone,
} from '@/lib/notes/noteRowStatus';
import type { Note } from '@/data';

const BADGE_TONES: Record<NoteRowStatusTone, { box: string; text: string }> = {
  neutral: { box: 'bg-tertiarySystemFill', text: 'text-secondaryLabel' },
  red: { box: 'bg-red-surface', text: 'text-red-text' },
  amber: { box: 'bg-amber-surface', text: 'text-amber-text' },
};

type NoteRowProps = {
  note: Note;
  bucket: DateBucketKey;
  onPress: () => void;
  onLongPress?: () => void;
  onDelete: (restore: RestoreRow) => void;
  onMove?: () => void;
  /** Match the parent GroupedList's tinted background. */
  tinted?: boolean;
  pushRejected?: boolean;
  awaitingConnection?: boolean;
  /** The first line of the note's transcript, shown when the note has no text of its own. */
  transcriptPreview?: string;
};

export function NoteRow({
  note,
  bucket,
  onPress,
  onLongPress,
  onDelete,
  onMove,
  tinted = false,
  pushRejected = false,
  awaitingConnection = false,
  transcriptPreview,
}: NoteRowProps) {
  const { palette } = useThemePalette();
  const title = note.title || 'Untitled';
  const preview = noteRowPreview(note, transcriptPreview);
  const timeLabel = formatNoteRowTime(note.updatedAt, bucket);
  const status = noteRowStatus(note, { pushRejected, awaitingConnection });
  const badge = status ? NOTE_ROW_STATUS_BADGES[status] : null;

  return (
    <SwipeableCard
      onDelete={onDelete}
      onMove={onMove}
      inset
      cardBackground={tinted ? palette.surfaceSecondary : palette.surfacePrimary}
    >
      <GroupedList.Row
        onPress={onPress}
        onLongPress={onLongPress}
        accessibilityRole="button"
        accessibilityLabel={[title, badge?.label, timeLabel, preview].filter(Boolean).join(', ')}
        contentInsetLeft={16}
      >
        <View className="gap-0.5">
          <View className="flex-row items-center gap-1.5">
            <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
              {note.noteType === 'meeting' && (
                <SystemIcon name="person.2" mdName="Users" size={14} color="secondaryLabel" />
              )}
              {note.noteType === 'upload' && (
                <SystemIcon
                  name="waveform"
                  mdName="AudioWaveform"
                  size={14}
                  color="secondaryLabel"
                />
              )}
              <Text className="flex-1 text-[16px] font-semibold text-label" numberOfLines={1}>
                {title}
              </Text>
            </View>
            {badge ? (
              <View
                testID={`note-row-status-${status}`}
                style={{ borderCurve: 'continuous' }}
                className={`max-w-[55%] shrink rounded-full px-2 py-0.5 ${BADGE_TONES[badge.tone].box}`}
              >
                <Text
                  numberOfLines={1}
                  className={`text-[11px] font-semibold ${BADGE_TONES[badge.tone].text}`}
                >
                  {badge.label}
                </Text>
              </View>
            ) : null}
            {note.isPrivate === 1 && (
              <View className="shrink-0">
                <SystemIcon name="icloud.slash" mdName="CloudOff" size={14} color="brand" />
              </View>
            )}
          </View>
          <Text className="text-[13px] text-secondaryLabel" numberOfLines={1}>
            <Text className="font-semibold text-secondaryLabel">{timeLabel}</Text>
            {timeLabel ? '  ' : ''}
            {preview}
          </Text>
        </View>
      </GroupedList.Row>
    </SwipeableCard>
  );
}
