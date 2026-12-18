import { router } from 'expo-router';
import { useNotesStore } from '@/android/store/useNotesStore';
import { safeHaptics } from '@/android/shared/lib/utils';

/** Write a note: a new note in the folder the user is in, opened with the keyboard up. */
export function startNote(folderId: number | undefined) {
  safeHaptics('light');
  const note = useNotesStore.getState().createNote(undefined, undefined, folderId);
  router.push({ pathname: '/(tabs)/(notes)/[id]', params: { id: String(note.id), fresh: '1' } });
}

type Place = { folderId?: number; spaceId?: number };

function placeParams(place: Place): Record<string, string> {
  const params: Record<string, string> = {};
  if (place.folderId != null) params.folderId = String(place.folderId);
  else if (place.spaceId != null) params.spaceId = String(place.spaceId);
  return params;
}

/** Upload audio: the system file picker, then the new note with progress inside it. */
export function startUpload(place: Place) {
  safeHaptics('light');
  router.push({ pathname: '/(tabs)/(notes)/import-audio', params: placeParams(place) });
}

/** Record a meeting: the start sheet's choices are carried to the recorder, which starts at once. */
export function startMeeting(place: Place & { eventId?: number; autostart?: boolean }) {
  safeHaptics('light');
  const { useActiveMeetingStore } =
    require('@/android/activeMeetingStore') as typeof import('@/android/activeMeetingStore');
  if (useActiveMeetingStore.getState().capture) {
    router.navigate('/(tabs)/(notes)/meeting-record');
    return;
  }
  const params = placeParams(place);
  if (place.eventId != null) params.eventId = String(place.eventId);
  if (place.autostart) params.autostart = '1';
  router.push({ pathname: '/(tabs)/(notes)/meeting-record', params });
}

/**
 * A meeting on OpenWhispr Cloud needs an account: the sign-in screen first, which comes back to
 * the recorder and starts it once signed in. The start sheet's folder, teamspace and event go
 * with it only from a guest, whose notes become the account's: signed out, signing in opens the
 * account's own notes, where those ids name something else.
 */
export function signInThenStartMeeting(place: Place & { eventId?: number }) {
  // Loaded on use, so the notes list needn't load the auth client.
  const { useAuthStore } =
    require('@/android/store/useAuthStore') as typeof import('@/android/store/useAuthStore');
  const guest = !!useAuthStore.getState().user?.isAnonymous;
  const params: Record<string, string> = {
    reason: 'meeting',
    returnTo: 'meeting',
    ...(guest ? placeParams(place) : {}),
  };
  if (guest && place.eventId != null) params.eventId = String(place.eventId);
  router.push({ pathname: '/auth', params });
}
