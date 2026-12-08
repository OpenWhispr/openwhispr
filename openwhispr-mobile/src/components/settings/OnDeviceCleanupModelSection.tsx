import React, { useCallback, useState } from 'react';
import { router, useFocusEffect } from 'expo-router';
import { SettingsRow, SettingsSection } from '@/components/ui/SettingsSection';
import {
  getLocalCleanupCatalog,
  LOCAL_CLEANUP_MODEL_TITLES,
  selectLocalCleanupEngine,
  type LocalCleanupAvailability,
  type LocalCleanupOptionKey,
} from '@/lib/localCleanupCatalog';
import { getLocalReasoningUnavailableMessage } from '@/lib/localReasoning';
import { pickLocalModel } from '@/lib/workflowModeSwitch';
import { resolveLocalCleanupChoice } from '@/services/reasoning/LocalCleanupModelService';
import { useModelDownloadStore } from '@/store/useModelDownloadStore';
import type { LocalReasoningReadiness } from '@/types';

type Props = {
  picked: LocalCleanupOptionKey | undefined;
};

const automaticDescription = 'Uses OpenWhispr Text Edit when downloaded, else Apple Intelligence.';

function radio(selected: boolean): { icon: string; mdIcon: 'CircleCheck' | 'Circle' } {
  return selected
    ? { icon: 'checkmark.circle.fill', mdIcon: 'CircleCheck' }
    : { icon: 'circle', mdIcon: 'Circle' };
}

function cleanupModelInUse(availability: LocalCleanupAvailability): string {
  const choice = selectLocalCleanupEngine(availability);
  if (choice.engine === 'openwhispr-gguf') {
    return `Using ${LOCAL_CLEANUP_MODEL_TITLES[choice.modelId]}.`;
  }
  if (choice.engine === 'apple-fm') {
    return 'Using Apple Intelligence.';
  }
  return 'Download a model or enable Apple Intelligence.';
}

export function OnDeviceCleanupModelSection({ picked }: Props): React.JSX.Element | null {
  const [availability, setAvailability] = useState<LocalCleanupAvailability | null>(null);
  const [appleReadiness, setAppleReadiness] = useState<LocalReasoningReadiness | null>(null);
  const completedCount = useModelDownloadStore((state) => state.completedCount);

  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      resolveLocalCleanupChoice(undefined, { refreshAppleReadiness: true })
        .then(({ availability: nextAvailability, appleReadiness: readiness }) => {
          if (cancelled) return;
          setAppleReadiness(readiness);
          setAvailability(nextAvailability);
        })
        .catch(() => undefined);

      return (): void => {
        cancelled = true;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [completedCount]),
  );

  if (!availability) return null;
  const catalog = getLocalCleanupCatalog(availability);
  const usable = (key: LocalCleanupOptionKey): boolean =>
    key === 'apple-fm'
      ? availability.appleFmReady
      : availability.llamaSupported && !!availability.downloaded[key];
  const effectivePick = picked && usable(picked) ? picked : undefined;

  return (
    <SettingsSection title="On-Device Cleanup Model">
      <SettingsRow
        {...radio(!effectivePick)}
        iconStyle="line"
        title="Automatic"
        description={
          effectivePick
            ? automaticDescription
            : `${automaticDescription} ${cleanupModelInUse(availability)}`
        }
        selected={!effectivePick}
        showChevron={false}
        onPress={() => pickLocalModel('cleanup', undefined)}
      />
      {catalog.map((entry) =>
        entry.downloaded ? (
          <SettingsRow
            key={entry.key}
            {...radio(effectivePick === entry.key)}
            iconStyle="line"
            title={entry.title}
            description={
              entry.recommended ? 'Recommended · Trained for dictation' : entry.description
            }
            selected={effectivePick === entry.key}
            showChevron={false}
            onPress={() => pickLocalModel('cleanup', entry.key)}
          />
        ) : (
          <SettingsRow
            key={entry.key}
            icon="arrow.down.circle"
            mdIcon="Download"
            iconStyle="line"
            title={entry.title}
            description={
              entry.recommended ? 'Recommended · Trained for dictation' : entry.description
            }
            subtitle="Download"
            onPress={() => router.push('/(account)/model-download')}
          />
        ),
      )}
      <SettingsRow
        {...radio(effectivePick === 'apple-fm')}
        iconStyle="line"
        title="Apple Intelligence"
        description={
          availability.appleFmReady
            ? 'Built into iOS · No download required'
            : getLocalReasoningUnavailableMessage(appleReadiness ?? undefined)
        }
        selected={effectivePick === 'apple-fm'}
        showChevron={false}
        onPress={
          availability.appleFmReady ? () => pickLocalModel('cleanup', 'apple-fm') : undefined
        }
      />
      {availability.llamaSupported ? (
        <SettingsRow
          icon="externaldrive"
          mdIcon="HardDrive"
          iconStyle="line"
          title="Manage downloads"
          onPress={() => router.push('/(account)/model-download')}
        />
      ) : null}
    </SettingsSection>
  );
}
