import React, { useCallback, useState } from 'react';
import { router, useFocusEffect } from 'expo-router';
import { SettingsRow, SettingsSection } from '@/components/ui/SettingsSection';
import { ModelLanguagesButton } from '@/components/settings/ModelLanguagesButton';
import {
  getLocalModelCatalog,
  LOCAL_MODEL_TITLES,
  type LocalModelKey,
} from '@/lib/localModelCatalog';
import { getPreferredTranscriptionLanguages } from '@/lib/transcriptionLanguage';
import { modelDownloadHref, modelDownloadRowState } from '@/lib/modelDownloadLink';
import { pickLocalModel } from '@/lib/workflowModeSwitch';
import { LocalTranscriptionService } from '@/services/transcription/LocalTranscriptionService';
import {
  PARAKEET_V3_LANGUAGES,
  localModelCoversLanguages,
  localModelKeyForParakeetVersion,
  localModelTakesPick,
  selectLocalEngine,
  type LocalEngineAvailability,
} from '@/services/transcription/localEngine';
import { useModelDownloadStore } from '@/store/useModelDownloadStore';

type Props = {
  scope: 'dictation' | 'upload';
  picked: LocalModelKey | undefined;
  // The workflow is saved to a mode Private mode locks and shown as Automatic, so tapping
  // Automatic must not replace that choice; picking a model still does.
  lockedChoice?: boolean;
};

const automaticDescription = 'Best downloaded model for your languages.';

function autoDetectNote(key: LocalModelKey, languages: string[]): string | undefined {
  if (languages.length > 0) return undefined;
  if (key !== 'openwhispr-ribbon-1' && key !== 'parakeet-v3') return undefined;
  return `Auto-detect is limited to ${PARAKEET_V3_LANGUAGES.size} European languages.`;
}

function modelInUse(languages: string[], availability: LocalEngineAvailability): string {
  const choice = selectLocalEngine(languages, availability);
  if (choice.engine === 'none') return 'No model is downloaded yet.';
  const key: LocalModelKey =
    choice.engine === 'parakeet'
      ? localModelKeyForParakeetVersion(choice.version)
      : choice.engine === 'gigaam'
        ? 'gigaam-v4-ctc'
        : 'whisper-base';

  // Automatic uses the only downloaded model even when it misses a language.
  const summary = `Using ${LOCAL_MODEL_TITLES[key]}.`;
  if (localModelCoversLanguages(key, languages)) return summary;
  return `${summary} ${autoDetectNote(key, languages) ?? "It doesn't cover your languages."}`;
}

function radio(selected: boolean): { icon: string; mdIcon: 'CircleCheck' | 'Circle' } {
  return selected
    ? { icon: 'checkmark.circle.fill', mdIcon: 'CircleCheck' }
    : { icon: 'circle', mdIcon: 'Circle' };
}

export function OnDeviceModelSection({
  scope,
  picked,
  lockedChoice = false,
}: Props): React.JSX.Element | null {
  const [availability, setAvailability] = useState<LocalEngineAvailability | null>(null);
  const completedCount = useModelDownloadStore((state) => state.completedCount);
  const downloads = useModelDownloadStore((state) => state.downloads);

  // Refresh on return from the download screen, where models are added or deleted.
  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      LocalTranscriptionService.getAvailability(scope)
        .then((next) => {
          if (!cancelled) setAvailability(next);
        })
        .catch(() => {
          /* The list stays hidden; switching modes already checked the model. */
        });
      return (): void => {
        cancelled = true;
      };
      // completedCount re-runs this when a download finishes while this page is open.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [completedCount, scope]),
  );

  if (!availability) return null;
  const languages = getPreferredTranscriptionLanguages();
  const catalog = getLocalModelCatalog(languages, availability);
  const usable = (key: LocalModelKey): boolean =>
    !!catalog.find((entry) => entry.key === key)?.downloaded && localModelTakesPick(key, languages);
  // A pick that is deleted or misses a language runs as Automatic, so show it that way.
  const effectivePick = picked && usable(picked) ? picked : undefined;

  return (
    <SettingsSection title="On-Device Model">
      <SettingsRow
        {...radio(!effectivePick)}
        iconStyle="line"
        title="Automatic"
        description={
          effectivePick
            ? automaticDescription
            : `${automaticDescription} ${modelInUse(languages, availability)}`
        }
        selected={!effectivePick}
        showChevron={false}
        onPress={lockedChoice ? undefined : () => pickLocalModel(scope, undefined)}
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
                usable(entry.key)
                  ? (autoDetectNote(entry.key, languages) ?? entry.languagesNote)
                  : `${entry.languagesNote} · Doesn't cover your languages`
              }
              descriptionAccessory={<ModelLanguagesButton model={entry.key} />}
              selected={effectivePick === entry.key}
              showChevron={false}
              onPress={usable(entry.key) ? () => pickLocalModel(scope, entry.key) : undefined}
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
            description={entry.languagesNote}
            descriptionAccessory={<ModelLanguagesButton model={entry.key} />}
            subtitle={rowState.subtitle}
            onPress={() => router.push(modelDownloadHref('speech', entry.key))}
          />
        );
      })}
      <SettingsRow
        icon="externaldrive"
        mdIcon="HardDrive"
        iconStyle="line"
        title="Manage downloads"
        onPress={() => router.push(modelDownloadHref('speech'))}
      />
    </SettingsSection>
  );
}
