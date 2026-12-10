import { useEffect } from 'react';
import { ActivityIndicator, Alert, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Text } from '@/components/ui/Text';
import { drainSharedCallImports, waitForConfigHydrated } from '@/lib/sharedCallImport';
import {
  consumePendingSharedImportId,
  markSharedImportLink,
  setSharedImportHolding,
} from '@/lib/sharedCallImportLink';
import { useNotesStore } from '@/store/useNotesStore';

function openRouteCleanly(target: string): void {
  if (router.canDismiss()) {
    router.dismissAll();
    router.navigate(target as never);
    return;
  }
  router.replace(target as never);
}

export default function ImportCallScreen() {
  const params = useLocalSearchParams<{ id?: string }>();
  const importId = typeof params.id === 'string' ? params.id : undefined;

  useEffect(() => {
    markSharedImportLink();
    setSharedImportHolding(true);
    consumePendingSharedImportId();
    let cancelled = false;

    const run = async () => {
      try {
        await waitForConfigHydrated();
        if (cancelled) return;
        const notesStore = useNotesStore.getState();
        if (!notesStore.isInitialized) {
          notesStore.initialize();
        }
        const result = await drainSharedCallImports({ preferredImportId: importId });
        if (cancelled) return;
        if (result.primaryNoteId != null) {
          useNotesStore.getState().setActiveNoteId(result.primaryNoteId);
          openRouteCleanly(`/(tabs)/(notes)/${result.primaryNoteId}`);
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
          const message =
            error instanceof Error && error.message.trim()
              ? error.message
              : "Couldn't import this call recording.";
          Alert.alert("Couldn't import call recording", message);
        }
      }
      if (!cancelled) {
        openRouteCleanly('/(tabs)/(notes)');
      }
    };

    run().catch(() => undefined);
    return () => {
      cancelled = true;
      setSharedImportHolding(false);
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
