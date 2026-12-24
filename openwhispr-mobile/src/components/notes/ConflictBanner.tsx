import { Pressable, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { formatRelativeTime } from '@/lib/utils';

const PREVIEW_LENGTH = 120;

export type ConflictVersion = {
  /** When this version was last edited; null when unknown. */
  editedAt: string | null;
  title: string | null;
  content: string;
  /** Generated notes / AI summary, previewed when raw content is empty. */
  enhancedContent?: string | null;
  /** The server's version is a deletion. */
  deleted?: boolean;
};

function describeVersion(version: ConflictVersion): string {
  if (version.deleted) return 'Deleted';
  return (
    version.content?.trim() ||
    version.enhancedContent?.trim() ||
    version.title?.trim() ||
    'No text'
  )
    .replace(/\s+/g, ' ')
    .slice(0, PREVIEW_LENGTH);
}

function VersionLine({
  label,
  version,
  testID,
}: {
  label: string;
  version: ConflictVersion;
  testID: string;
}) {
  const edited = version.editedAt ? formatRelativeTime(version.editedAt, 'long') : '';
  return (
    <View testID={testID} className="gap-0.5">
      <Text className="text-[12px] font-semibold text-secondaryLabel">
        {edited ? `${label} · ${edited}` : label}
      </Text>
      <Text className="text-[13px] leading-[18px] text-label" numberOfLines={2}>
        {describeVersion(version)}
      </Text>
    </View>
  );
}

type ConflictBannerProps = {
  /** This device's version, with any unsaved edit. */
  mine: ConflictVersion;
  /** The parked server copy; null when it could not be read. */
  server: ConflictVersion | null;
  /** False when the parked server copy failed to parse — "Use server copy" has nothing to
   * apply in that case, so only Keep mine is offered (see notesRepository.resolveConflictUseServer). */
  canUseServerCopy: boolean;
  onKeepMine: () => void;
  onUseServer: () => void;
  /** Saves this device's version as a new note and uses the server copy here. */
  onKeepBoth: () => void;
};

/** Shown on the note editor when the note has a server copy parked from a push-time conflict
 * (see notesRepository.listConflictedNotes). Card/CTA layout matches ParakeetNudgeBanner, the
 * app's existing inline-alert pattern. */
export function ConflictBanner({
  mine,
  server,
  canUseServerCopy,
  onKeepMine,
  onUseServer,
  onKeepBoth,
}: ConflictBannerProps) {
  return (
    <View
      className="mb-4 gap-3 rounded-[16px] border border-border-default bg-surface-primary p-4"
      style={{ borderCurve: 'continuous' }}
      testID="conflict-banner"
    >
      <View className="flex-row items-start gap-3">
        <View className="h-9 w-9 items-center justify-center rounded-[10px] border border-amber-border bg-amber-surface">
          <SystemIcon
            name="exclamationmark.triangle.fill"
            mdName="TriangleAlert"
            size={18}
            color="amberSolid"
          />
        </View>
        <View className="min-w-0 flex-1 gap-1">
          <Text className="text-[16px] font-semibold text-label">Edited elsewhere</Text>
          <Text className="text-[14px] leading-5 text-secondaryLabel">
            This note was edited on another device.
          </Text>
        </View>
      </View>
      <View className="gap-2">
        <VersionLine label="This device" version={mine} testID="conflict-banner-mine" />
        {server ? (
          <VersionLine label="Server copy" version={server} testID="conflict-banner-server" />
        ) : null}
      </View>
      <View className="flex-row flex-wrap gap-2.5">
        <Pressable
          onPress={onKeepMine}
          accessibilityRole="button"
          accessibilityLabel="Keep mine"
          testID="conflict-banner-keep-mine"
          className="h-9 items-center justify-center rounded-full bg-brand px-4"
          style={({ pressed }) => ({ opacity: pressed ? 0.85 : 1, borderCurve: 'continuous' })}
        >
          <Text className="text-[14px] font-semibold text-white">Keep mine</Text>
        </Pressable>
        {canUseServerCopy && (
          <Pressable
            onPress={onUseServer}
            accessibilityRole="button"
            accessibilityLabel="Use server copy"
            testID="conflict-banner-use-server"
            className="h-9 items-center justify-center rounded-full border border-border-default bg-surface-secondary px-4"
            style={({ pressed }) => ({ opacity: pressed ? 0.75 : 1, borderCurve: 'continuous' })}
          >
            <Text className="text-[14px] font-medium text-label">Use server copy</Text>
          </Pressable>
        )}
        {canUseServerCopy && !server?.deleted && (
          <Pressable
            onPress={onKeepBoth}
            accessibilityRole="button"
            accessibilityLabel="Keep both"
            accessibilityHint="Saves this device's version as a new note"
            testID="conflict-banner-keep-both"
            className="h-9 items-center justify-center rounded-full border border-border-default bg-surface-secondary px-4"
            style={({ pressed }) => ({ opacity: pressed ? 0.75 : 1, borderCurve: 'continuous' })}
          >
            <Text className="text-[14px] font-medium text-label">Keep both</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}
