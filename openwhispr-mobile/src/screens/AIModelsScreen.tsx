import React, { useCallback, useEffect, useState } from 'react';
import { AppState, Platform, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { useHeaderHeight } from 'expo-router/react-navigation';
import { SettingsRow, SettingsSection } from '@/components/ui/SettingsSection';
import { SettingsScreen } from '@/components/ui/SettingsScreen';
import { SettingsSwitch } from '@/components/ui/SettingsSwitch';
import type { LucideIconName } from '@/components/ui/SystemIcon';
import { Toast } from '@/components/ui/Toast';
import { useConfigToggle } from '@/hooks/useConfigToggle';
import { useToast } from '@/hooks/useToast';
import { confirmDestructive } from '@/lib/alerts';
import {
  WORKFLOW_LABELS,
  WORKFLOWS,
  cloudAccessFor,
  workflowSelection,
  workflowSummary,
} from '@/lib/aiWorkflows';
import {
  isLocalCleanupOptionKey,
  LOCAL_CLEANUP_GGUF_ENABLED,
  type LocalCleanupChoice,
} from '@/lib/localCleanupCatalog';
import { formatBytes, modelDownloadHref } from '@/lib/modelDownloadLink';
import type { InferenceSelection, MobileInferenceScope } from '@/lib/mobileProviders';
import {
  LocalCleanupModelService,
  resolveLocalCleanupChoice,
} from '@/services/reasoning/LocalCleanupModelService';
import {
  clearProviderCredentials,
  getProviderCredentialReference,
  getProviderCredentialStatus,
  subscribeProviderCredentialChanges,
} from '@/services/providers/ProviderCredentials';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useModelDownloadStore } from '@/store/useModelDownloadStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import type { LocalReasoningReadiness } from '@/types';

const WORKFLOW_ICONS: Record<MobileInferenceScope, { icon: string; mdIcon: LucideIconName }> = {
  dictation: { icon: 'waveform', mdIcon: 'AudioLines' },
  upload: { icon: 'square.and.arrow.up', mdIcon: 'Upload' },
  cleanup: { icon: 'sparkles', mdIcon: 'Sparkles' },
  notes: { icon: 'doc.text', mdIcon: 'FileText' },
  noteChat: { icon: 'bubble.left.and.bubble.right', mdIcon: 'MessagesSquare' },
  agent: { icon: 'person.wave.2', mdIcon: 'UserRoundCog' },
};

function localReasoningStatusLabel(readiness: LocalReasoningReadiness | null): string {
  if (
    Platform.OS !== 'ios' &&
    (readiness?.status === 'unsupportedOS' ||
      readiness?.status === 'unsupportedDevice' ||
      readiness?.status === 'unavailable' ||
      readiness?.status === 'disabled')
  ) {
    return 'Not available on Android';
  }
  switch (readiness?.status) {
    case 'ready':
      return 'Ready';
    case 'disabled':
      return 'Disabled';
    case 'appleIntelligenceOff':
      return 'Apple Intelligence off';
    case 'modelNotReady':
      return 'Downloading model';
    case 'unsupportedLanguage':
      return 'Language not supported';
    case 'unavailable':
      return 'Not eligible';
    case 'unsupportedDevice':
      return 'Not supported on this iPhone';
    case 'unsupportedOS':
      return 'Needs iOS 26';
    default:
      return 'Checking...';
  }
}

// Same lookup the workflow page uses; a key that exists but cannot be read is not reported missing.
async function isKeyMissing(selection: InferenceSelection | undefined): Promise<boolean> {
  if (selection?.mode !== 'providers' || !selection.providerId) return false;
  // A Custom endpoint may run without a key unless one was saved for it.
  if (selection.providerId === 'custom' && !selection.credentialRef) return false;
  try {
    const reference = await getProviderCredentialReference(
      selection.providerId,
      selection.endpoint,
    );
    const status = await getProviderCredentialStatus(reference).catch(() => ({
      isConfigured: true,
    }));
    return !status.isConfigured;
  } catch {
    return false;
  }
}

export default function AIModelsScreen(): React.JSX.Element {
  const config = useConfigStore((state) => state.config);
  const activeMode = useProcessingModeStore((state) => state.activeMode);
  const cloudAccess = useAuthStore((state) => cloudAccessFor(state.user));
  const [localReadiness, setLocalReadiness] = useState<LocalReasoningReadiness | null>(null);
  const [cleanupChoice, setCleanupChoice] = useState<LocalCleanupChoice | null>(null);
  const [legacyCleanupBytes, setLegacyCleanupBytes] = useState(0);
  const completedCount = useModelDownloadStore((state) => state.completedCount);
  const localIntelligenceEnabled = config?.appleLocalIntelligenceEnabled ?? true;
  const handleToggleLocalIntelligence = useConfigToggle('appleLocalIntelligenceEnabled');
  const [busy, setBusy] = useState(false);
  const { toast, showToast } = useToast();
  const headerHeight = useHeaderHeight();
  const [missingKeys, setMissingKeys] = useState<MobileInferenceScope[]>([]);
  const cleanupSelection = workflowSelection(config, 'cleanup', activeMode, cloudAccess);
  const pickedCleanupModel =
    cleanupSelection.mode === 'local' && isLocalCleanupOptionKey(cleanupSelection.modelId)
      ? cleanupSelection.modelId
      : undefined;

  useEffect(() => {
    if (Platform.OS !== 'ios') return undefined;
    let cancelled = false;
    const check = (): void => {
      Promise.all(WORKFLOWS.map((scope) => isKeyMissing(config?.inference?.[scope]))).then(
        (missing) => {
          if (cancelled) return;
          const next = WORKFLOWS.filter((_, index) => missing[index]);
          setMissingKeys((current) => (current.join() === next.join() ? current : next));
        },
      );
    };
    check();
    const unsubscribe = subscribeProviderCredentialChanges(check);
    return (): void => {
      cancelled = true;
      unsubscribe();
    };
  }, [config]);

  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      if (Platform.OS === 'ios' && !localIntelligenceEnabled) {
        setLocalReadiness({ status: 'disabled', tokenCounting: false });
      }
      const check = (): void => {
        const checkAppleReadiness = Platform.OS !== 'ios' || localIntelligenceEnabled;
        resolveLocalCleanupChoice(pickedCleanupModel, {
          refreshAppleReadiness: checkAppleReadiness,
        })
          .then(({ choice, appleReadiness }) => {
            if (cancelled) return;
            if (checkAppleReadiness) {
              setLocalReadiness(appleReadiness);
              setCleanupChoice(choice);
            } else {
              setCleanupChoice(choice.engine === 'openwhispr-gguf' ? choice : null);
            }
          })
          .catch(() => undefined);
        if (!LOCAL_CLEANUP_GGUF_ENABLED) {
          LocalCleanupModelService.getLegacyCleanupStorageBytes()
            .then((bytes) => {
              if (!cancelled) setLegacyCleanupBytes(bytes);
            })
            .catch(() => undefined);
        } else {
          setLegacyCleanupBytes(0);
        }
      };
      check();
      // Apple Intelligence is turned on, or finishes its model, outside the app.
      const subscription = AppState.addEventListener('change', (state) => {
        if (state === 'active') check();
      });
      return () => {
        cancelled = true;
        subscription.remove();
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [completedCount, localIntelligenceEnabled, pickedCleanupModel]),
  );

  function removeAllCredentials(): void {
    confirmDestructive(
      'Remove all provider keys?',
      'Every provider key saved on this iPhone is deleted, including keys for Custom endpoints you no longer use. Workflows that use them stop until you add a key again.',
      async (): Promise<void> => {
        setBusy(true);
        try {
          await clearProviderCredentials();
          showToast('All provider keys were removed.', 'success');
        } catch {
          showToast('Unable to remove every provider key. Please try again.', 'error');
        } finally {
          setBusy(false);
        }
      },
      { destructiveLabel: 'Remove' },
    );
  }

  const onDeviceUnavailable =
    localReadiness && localReadiness.status !== 'ready'
      ? localReasoningStatusLabel(localReadiness)
      : undefined;

  return (
    <View className="flex-1 bg-systemBackground">
      <SettingsScreen>
        <SettingsSection title="Workflows">
          {WORKFLOWS.map((scope) => (
            <SettingsRow
              key={scope}
              iconStyle="line"
              {...WORKFLOW_ICONS[scope]}
              title={WORKFLOW_LABELS[scope]}
              subtitle={workflowSummary(config, scope, activeMode, {
                keyMissing: missingKeys.includes(scope),
                onDeviceUnavailable,
                localCleanupChoice: scope === 'cleanup' ? cleanupChoice : undefined,
                cloudAccess,
              })}
              onPress={() => router.push({ pathname: '/(account)/ai-workflow', params: { scope } })}
            />
          ))}
        </SettingsSection>
        <SettingsSection title="On-Device">
          <SettingsRow
            iconStyle="line"
            icon="sparkles"
            mdIcon="Sparkles"
            title="Local Apple Intelligence"
            description={`Status: ${localReasoningStatusLabel(localReadiness)}\nRuns On-Device text workflows, and private and signed-out note generation.`}
            rightElement={
              Platform.OS === 'ios' ? (
                <SettingsSwitch
                  value={localIntelligenceEnabled}
                  onValueChange={handleToggleLocalIntelligence}
                />
              ) : undefined
            }
            showChevron={false}
          />
          <SettingsRow
            iconStyle="line"
            icon="person.2"
            mdIcon="Users"
            title="Speaker Separation"
            description="Required for meeting transcription."
            onPress={() => router.push('/(account)/diarization-model')}
          />
          {legacyCleanupBytes > 0 ? (
            <SettingsRow
              iconStyle="line"
              icon="trash"
              mdIcon="Trash2"
              title="Unused Cleanup Models"
              description={`${formatBytes(legacyCleanupBytes)} on device · Delete to free up storage.`}
              onPress={() => router.push(modelDownloadHref('cleanup'))}
            />
          ) : null}
        </SettingsSection>
        {Platform.OS === 'ios' ? (
          <SettingsSection>
            <SettingsRow
              iconStyle="line"
              icon="trash"
              mdIcon="Trash2"
              title="Remove All Provider Keys"
              destructive
              showChevron={false}
              onPress={busy ? undefined : removeAllCredentials}
            />
          </SettingsSection>
        ) : null}
      </SettingsScreen>
      <Toast {...toast} topOffset={headerHeight + 8} />
    </View>
  );
}
