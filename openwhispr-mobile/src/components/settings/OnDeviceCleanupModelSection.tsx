import React, { useCallback, useState } from 'react';
import { Platform } from 'react-native';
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
import { modelDownloadHref, modelDownloadRowState } from '@/lib/modelDownloadLink';
import { pickLocalModel } from '@/lib/workflowModeSwitch';
import { resolveLocalCleanupChoice } from '@/services/reasoning/LocalCleanupModelService';
import { useModelDownloadStore } from '@/store/useModelDownloadStore';
import type { LocalReasoningReadiness } from '@/types';

type Props = {
  picked: LocalCleanupOptionKey | undefined;
};

function automaticDescription(): string {
  return Platform.OS === 'ios'
    ? 'Uses OpenWhispr Text Edit when downloaded, else Apple Intelligence.'
    : 'Uses the best downloaded OpenWhispr Text Edit model for this device.';
}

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
  if (Platform.OS === 'ios' && choice.engine === 'apple-fm') {
    return 'Using Apple Intelligence.';
  }
  return Platform.OS === 'ios'
    ? 'Download a model or enable Apple Intelligence.'
    : 'Download a model to enable on-device cleanup.';
}

function automaticRowDescription(
  availability: LocalCleanupAvailability,
  appleReadiness: LocalReasoningReadiness | null,
  hasExplicitPick: boolean,
): string {
  if (!availability.llamaSupported) {
    if (Platform.OS !== 'ios') {
      return 'On-device cleanup is currently unavailable.';
    }
    if (availability.appleFmReady) {
      return hasExplicitPick
        ? 'Uses Apple Intelligence on this iPhone.'
        : 'Using Apple Intelligence on this iPhone.';
    }
    return appleReadiness
      ? getLocalReasoningUnavailableMessage(appleReadiness)
      : 'Enable Apple Intelligence to run on-device cleanup.';
  }
  const base = automaticDescription();
  return hasExplicitPick ? base : `${base} ${cleanupModelInUse(availability)}`;
}

export function OnDeviceCleanupModelSection({ picked }: Props): React.JSX.Element | null {
  const [availability, setAvailability] = useState<LocalCleanupAvailability | null>(null);
  const [appleReadiness, setAppleReadiness] = useState<LocalReasoningReadiness | null>(null);
  const completedCount = useModelDownloadStore((state) => state.completedCount);
  const downloads = useModelDownloadStore((state) => state.downloads);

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
  const isIOS = Platform.OS === 'ios';
  const catalog = getLocalCleanupCatalog(availability);
  const usable = (key: LocalCleanupOptionKey): boolean =>
    key === 'apple-fm'
      ? isIOS && availability.appleFmReady
      : availability.llamaSupported && !!availability.downloaded[key];
  const effectivePick = picked && usable(picked) ? picked : undefined;

  return (
    <SettingsSection title="On-Device Cleanup Model">
      <SettingsRow
        {...radio(!effectivePick)}
        iconStyle="line"
        title="Automatic"
        description={automaticRowDescription(availability, appleReadiness, Boolean(effectivePick))}
        selected={!effectivePick}
        showChevron={false}
        onPress={() => pickLocalModel('cleanup', undefined)}
      />
      {catalog.map((entry) => {
        if (entry.downloaded) {
          return (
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
          );
        }
        const rowState = modelDownloadRowState(downloads[entry.key]);
        return (
          <SettingsRow
            key={entry.key}
            icon={rowState.icon}
            mdIcon={rowState.mdIcon}
            iconStyle="line"
            title={entry.title}
            description={
              entry.recommended ? 'Recommended · Trained for dictation' : entry.description
            }
            subtitle={rowState.subtitle}
            onPress={() => router.push(modelDownloadHref('cleanup', entry.key))}
          />
        );
      })}
      {isIOS ? (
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
      ) : null}
      {availability.llamaSupported ? (
        <SettingsRow
          icon="externaldrive"
          mdIcon="HardDrive"
          iconStyle="line"
          title="Manage downloads"
          onPress={() => router.push(modelDownloadHref('cleanup'))}
        />
      ) : null}
    </SettingsSection>
  );
}
