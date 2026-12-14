import { useEffect } from 'react';
import { ActivityIndicator, Alert, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Text } from '@/components/ui/Text';
import {
  drainSharedCallImports,
  toFriendlyCallImportError,
  waitForConfigHydrated,
} from '@/lib/sharedCallImport';
import { consumePendingSharedImportId } from '@/lib/sharedCallImportLink';
import { useNotesStore } from '@/store/useNotesStore';

function openRouteCleanly(target: string): void {
  if (router.canDismiss()) {
    router.dismissAll();
    router.navigate(target as never, { withAnchor: true });
    return;
  }
  router.replace(target as never, { withAnchor: true });
}

function dismissOrFallbackToNotes(): void {
  if (router.canDismiss()) {
    router.dismiss();
    return;
  }
  router.replace('/(tabs)/(notes)' as never, { withAnchor: true });
}

export default function ImportCallScreen() {
  const params = useLocalSearchParams<{ id?: string }>();
  const trimmedId = typeof params.id === 'string' ? params.id.trim() : '';
  const importId = trimmedId || undefined;

  useEffect(() => {
    const abortController = new AbortController();
    let cancelled = false;

    const run = async () => {
      try {
        const hydrated = await waitForConfigHydrated(5_000, abortController.signal);
        // Consume after initial commit effects settle so RootLayout's post-auth effect never
        // races with ImportCallScreen, while still clearing any stale pending ID before sign-out.
        consumePendingSharedImportId();
        if (cancelled) return;
        if (!hydrated) {
          Alert.alert(
            "Couldn't import call recording",
            'OpenWhispr is still loading your settings. Please try opening the recording again.',
          );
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
          const secondaryError = Object.entries(result.errorsByImportId).find(
            ([id]) => id !== importId,
          )?.[1];
          useNotesStore.getState().setActiveNoteId(result.primaryNoteId);
          openRouteCleanly(`/(tabs)/(notes)/${result.primaryNoteId}`);
          if (secondaryError) {
            Alert.alert('Some recordings could not be imported', secondaryError);
          }
          return;
        }
        const errorMessage =
          (importId && result.errorsByImportId[importId]) ||
          Object.values(result.errorsByImportId)[0];
        if (errorMessage) {
          Alert.alert("Couldn't import call recording", errorMessage);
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
