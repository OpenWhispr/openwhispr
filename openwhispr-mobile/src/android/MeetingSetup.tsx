import { useEffect, useRef } from 'react';
import { ActivityIndicator, ScrollView, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { useAuthStore } from '@/android/store/useAuthStore';
import { meetingRoute } from './meetingRouting';
import { signInThenStartMeeting } from './notes/start';
import { Text } from '@/components/ui/Text';
import { Button, Card, useUiStyles } from './ui';

/** How long a start from the Notes Start sheet waits for its calendar event to load. */
const AUTOSTART_WAIT_MS = 1500;

export function MeetingSetup({
  onStart,
  busy,
  autoStart = false,
  ready = true,
}: {
  onStart: () => void;
  busy: boolean;
  /** Started from the Notes Start sheet (Figma R0): begin at once instead of asking again. */
  autoStart?: boolean;
  /** Whatever the start needs has loaded (the picked calendar event); waits at most 1.5 s. */
  ready?: boolean;
}) {
  const styles = useUiStyles();
  const { t } = useTranslation('android');
  const params = useLocalSearchParams<{ folderId?: string; spaceId?: string; eventId?: string }>();
  // Subscribed so signing in re-renders; meetingRoute reads the same store.
  useAuthStore((state) => state.user);
  const route = meetingRoute();
  // Meetings on the phone record locally; the others connect live (a key needs no account).
  const privateMode = route === 'on_device' || route === 'private_mode';
  const canStart = route !== 'needs_account';
  const started = useRef(false);
  const startRef = useRef(onStart);
  startRef.current = onStart;
  useEffect(() => {
    if (!autoStart || !canStart || started.current) return;
    const go = () => {
      if (started.current) return;
      started.current = true;
      startRef.current();
    };
    // After the recorder's own mount effects, which reset its start generation and would
    // otherwise cancel a start made during the same commit.
    const timer = setTimeout(go, ready ? 50 : AUTOSTART_WAIT_MS);
    return () => clearTimeout(timer);
  }, [autoStart, canStart, ready]);
  if (autoStart && canStart && (busy || !started.current))
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator />
      </View>
    );
  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Text accessibilityRole="header" style={styles.title}>
        {t('meetingSetupTitle')}
      </Text>
      <Card>
        <Text style={styles.body}>{t(privateMode ? 'meetingLocalBody' : 'meetingCloudBody')}</Text>
        {privateMode ? (
          <>
            <Button label={t('meetingStart')} busy={busy} onPress={onStart} />
            <Button
              secondary
              label={t('models')}
              onPress={() => router.push('/(account)/ai-models')}
            />
          </>
        ) : !canStart ? (
          <Button
            label={t('signIn')}
            onPress={() =>
              signInThenStartMeeting({
                folderId: params.folderId ? Number(params.folderId) : undefined,
                spaceId: params.spaceId ? Number(params.spaceId) : undefined,
                eventId: params.eventId ? Number(params.eventId) : undefined,
              })
            }
          />
        ) : (
          <Button label={t('meetingStart')} busy={busy} onPress={onStart} />
        )}
      </Card>
    </ScrollView>
  );
}
