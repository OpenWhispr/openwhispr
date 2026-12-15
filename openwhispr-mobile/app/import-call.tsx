import { useEffect } from 'react';
import { ActivityIndicator, Alert, View } from 'react-native';
import { router, useLocalSearchParams, type Href } from 'expo-router';
import { Text } from '@/components/ui/Text';
import {
  acquireImportCallScreenOwnership,
  claimUnhandledOutboxError,
  drainSharedCallImports,
  markOutboxErrorsHandled,
  toFriendlyCallImportError,
  waitForConfigHydrated,
} from '@/lib/sharedCallImport';
import {
  consumePendingSharedImportId,
  consumePendingSharedImportIdIfMatches,
} from '@/lib/sharedCallImportLink';
import { useConfigStore } from '@/store/useConfigStore';
import { useNotesStore } from '@/store/useNotesStore';

function openRouteCleanly(target: Href): void {
  if (router.canDismiss()) {
    router.dismissAll();
    router.navigate(target, { withAnchor: true });
    return;
  }
  router.replace(target, { withAnchor: true });
}

function dismissOrFallbackToNotes(): void {
  if (router.canDismiss()) {
    router.dismiss();
    return;
  }
  router.replace('/(tabs)/(notes)' as Href, { withAnchor: true });
}

export default function ImportCallScreen() {
  const params = useLocalSearchParams<{ id?: string }>();
  const trimmedId = typeof params.id === 'string' ? params.id.trim() : '';
  const importId = trimmedId || undefined;

  useEffect(() => {
    const releaseOwnership = acquireImportCallScreenOwnership();
    const abortController = new AbortController();
    let cancelled = false;

    const run = async () => {
      try {
        const hydrated = await waitForConfigHydrated(5_000, abortController.signal);
        if (cancelled) return;
        // Consume after initial commit effects settle so RootLayout's post-auth effect never
        // races with ImportCallScreen, while still clearing any stale pending ID before sign-out.
        consumePendingSharedImportId();
        if (!hydrated) {
          const message = useConfigStore.getState().loadError
            ? "Couldn't load your settings. Please try again."
            : 'OpenWhispr is still loading your settings. Please try opening the recording again.';
          Alert.alert("Couldn't import call recording", message);
          dismissOrFallbackToNotes();
          return;
        }
        const notesStore = useNotesStore.getState();
        if (!notesStore.isInitialized) {
          notesStore.initialize();
        }
        const result = await drainSharedCallImports({ preferredImportId: importId });
        if (cancelled) return;
        if (result.primaryNoteId != null) {
          const secondaryEntry = Object.entries(result.errorsByImportId).find(
            ([id]) => id !== importId,
          );
          const shouldAlertSecondary =
            secondaryEntry != null &&
            claimUnhandledOutboxError(secondaryEntry[0], secondaryEntry[1]);
          markOutboxErrorsHandled(result.errorsByImportId);
          useNotesStore.getState().setActiveNoteId(result.primaryNoteId);
          openRouteCleanly(`/(tabs)/(notes)/${result.primaryNoteId}` as Href);
          if (shouldAlertSecondary) {
            Alert.alert('Some recordings could not be imported', secondaryEntry[1]);
          }
          return;
        }
        const primaryErrorEntry: [string, string] | undefined =
          importId && result.errorsByImportId[importId]
            ? [importId, result.errorsByImportId[importId]]
            : Object.entries(result.errorsByImportId)[0];
        const shouldAlertPrimary =
          primaryErrorEntry != null &&
          claimUnhandledOutboxError(primaryErrorEntry[0], primaryErrorEntry[1]);
        markOutboxErrorsHandled(result.errorsByImportId);
        if (shouldAlertPrimary) {
          Alert.alert("Couldn't import call recording", primaryErrorEntry[1]);
        }
      } catch (error) {
        if (!cancelled) {
          Alert.alert("Couldn't import call recording", toFriendlyCallImportError(error));
        }
      }
      if (!cancelled) {
        dismissOrFallbackToNotes();
      }
    };

    run().catch(() => undefined);
    return () => {
      cancelled = true;
      abortController.abort();
      consumePendingSharedImportIdIfMatches(importId ?? '');
      releaseOwnership();
    };
  }, [importId]);

  return (
    <View className="flex-1 items-center justify-center bg-systemBackground px-6">
      <ActivityIndicator size="large" />
      <Text className="mt-4 text-base font-medium text-label">Importing call recording…</Text>
      <Text className="mt-1 text-center text-sm text-secondaryLabel">
        Preparing audio for transcription and post-call notes.
      </Text>
    </View>
  );
}
