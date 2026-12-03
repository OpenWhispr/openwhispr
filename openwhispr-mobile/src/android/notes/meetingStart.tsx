import React, { useEffect, useState } from 'react';
import { useIsFocused } from '@react-navigation/native';
import { router } from 'expo-router';
import type { GoogleCalendarEvent } from '@/data/calendarTypes';
import { useNotesStore } from '@/android/store/useNotesStore';
import { meetingOnDevice } from '../meetingRouting';
import { StartSheet } from './sheets';
import { signInThenStartMeeting, startMeeting } from './start';
import { useAuthStore } from '@/android/store/useAuthStore';
import { requiresRealAccount } from '@/android/lib/accountAccess';
import { useTodayMeetings } from './calendar';
import {
  takeMeetingSheetRequest,
  useMeetingSheetRequest,
  type MeetingStartNotice,
} from './meetingSheetRequest';

/**
 * R0 from any Notes screen: "Record a meeting" opens the Start sheet; Start recording goes to
 * the recorder, which starts at once in the folder (or space) the user was in.
 */
export function useMeetingStart(place: { folderId?: number; spaceId?: number }) {
  const { events, now } = useTodayMeetings();
  const [visible, setVisible] = useState(false);
  const [event, setEvent] = useState<GoogleCalendarEvent | null>(null);
  const [onDevice, setOnDevice] = useState(false);
  const [keyName, setKeyName] = useState<string | null>(null);
  const [needsModel, setNeedsModel] = useState(false);
  const [notice, setNotice] = useState<MeetingStartNotice | null>(null);
  // Where Start recording files the meeting: this screen's folder, or the one a recorder that sent
  // the user back was started in.
  const [startPlace, setStartPlace] = useState(place);
  const checkModel = () =>
    useNotesStore
      .getState()
      .isLocalAsrModelReady()
      .then((ready) => setNeedsModel(!ready))
      .catch(() => setNeedsModel(false));
  const open = (
    preferred?: GoogleCalendarEvent | null,
    why: MeetingStartNotice | null = null,
    from = place,
  ) => {
    setStartPlace(from);
    const local = meetingOnDevice();
    setOnDevice(local);
    // Named as Settings → Processing → Meetings names it, since that key is what records.
    const { meetingKey } =
      require('../providers/liveMeeting') as typeof import('../providers/liveMeeting');
    const { KEY_PROVIDERS } = require('../settings/ownKey') as typeof import('../settings/ownKey');
    const key = local ? null : meetingKey();
    setKeyName(key ? (KEY_PROVIDERS.find(({ id }) => id === key.providerId)?.name ?? null) : null);
    setNeedsModel(false);
    if (local) void checkModel();
    // A meeting under way or within the hour is the likely one; otherwise none.
    setEvent(
      preferred !== undefined
        ? preferred
        : (events.find((value) => Date.parse(value.startAt) - now <= 60 * 60 * 1000) ?? null),
    );
    setNotice(why);
    setVisible(true);
  };
  // The recorder sent the user back (it couldn't start, or was opened without this sheet):
  // the Notes screen in front opens the sheet again, saying why.
  const focused = useIsFocused();
  const request = useMeetingSheetRequest((state) => state.request);
  useEffect(() => {
    if (!focused || !request) return;
    const taken = takeMeetingSheetRequest();
    if (!taken) return;
    const { notice: why, eventId, folderId, spaceId } = taken;
    open(
      // The event it was started with, when today's list still has it; otherwise no event.
      events.find((value) => value.id === eventId) ?? null,
      why,
      folderId !== undefined || spaceId !== undefined ? { folderId, spaceId } : place,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focused, request]);
  return {
    open: (preferred?: GoogleCalendarEvent | null) => open(preferred),
    sheet: (
      <StartSheet
        visible={visible}
        onClose={() => setVisible(false)}
        events={events}
        event={event}
        onPickEvent={setEvent}
        onDevice={onDevice}
        keyName={keyName}
        needsModel={needsModel}
        notice={notice}
        now={now}
        onChange={() => {
          setVisible(false);
          router.push('/(account)/ai-models');
        }}
        onModelsChanged={() => void checkModel()}
        onStart={() => {
          setVisible(false);
          // OpenWhispr Cloud needs an account; this phone and a saved key don't.
          const { meetingKey } =
            require('../providers/liveMeeting') as typeof import('../providers/liveMeeting');
          if (
            !meetingOnDevice() &&
            !meetingKey() &&
            requiresRealAccount(useAuthStore.getState().user)
          )
            signInThenStartMeeting({ ...startPlace, eventId: event?.id });
          else startMeeting({ ...startPlace, eventId: event?.id, autostart: true });
        }}
      />
    ),
  };
}
