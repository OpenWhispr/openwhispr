import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSystemAudioPermission } from "./useSystemAudioPermission";
import { canManageSystemAudioInApp } from "../utils/systemAudioAccess";
import { connectCalendar, type CalendarProvider } from "../utils/calendarConnect";

const CALENDAR_I18N_KEYS: Record<CalendarProvider, string> = {
  google: "integrations.googleCalendar",
  microsoft: "integrations.microsoftCalendar",
  apple: "integrations.appleCalendar",
};

/** Connects one calendar at a time, and words why the last attempt didn't go through. */
export function useCalendarConnect() {
  const { t } = useTranslation();
  const systemAudio = useSystemAudioPermission();
  const [connecting, setConnecting] = useState<CalendarProvider | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [appleDenied, setAppleDenied] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);

  const ensureSystemAudio = useCallback(async () => {
    if (systemAudio.granted || !canManageSystemAudioInApp(systemAudio)) return true;
    return systemAudio.request();
  }, [systemAudio]);

  const connect = useCallback(
    async (provider: CalendarProvider) => {
      const controller = new AbortController();
      controllerRef.current = controller;
      setConnecting(provider);
      setError(null);
      setAppleDenied(false);
      try {
        // Recording a meeting needs system audio; connecting a calendar does not.
        // Awaited so the permission dialog doesn't race the OAuth browser window,
        // but a denial doesn't stop the connection: that left a user who declined
        // the prompt unable to connect any calendar at all.
        await ensureSystemAudio();

        const result = await connectCalendar(provider, controller.signal);
        if (result === "denied") {
          // Only a real permission denial sends the user to Privacy settings.
          setAppleDenied(true);
          setError(t("integrations.appleCalendar.permissionDeniedDescription"));
        } else if (result === "failed") {
          setError(t(`${CALENDAR_I18N_KEYS[provider]}.connectFailedDescription`));
        }
      } finally {
        if (controllerRef.current === controller) controllerRef.current = null;
        setConnecting(null);
      }
    },
    [ensureSystemAudio, t]
  );

  const cancel = useCallback(() => controllerRef.current?.abort(), []);

  return { connecting, error, appleDenied, connect, cancel };
}
