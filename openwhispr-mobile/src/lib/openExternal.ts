import { Alert, Linking, Platform } from 'react-native';

/**
 * Hands `url` to the default browser. Resolves `true` when the OS took it and
 * `false` when it could not be opened, allowing callers to unwind any state
 * armed for an external round trip.
 */
export async function openExternal(url: string, fallbackMessage?: string): Promise<boolean> {
  try {
    const supported = await Linking.canOpenURL(url);
    if (supported) {
      await Linking.openURL(url);
      return true;
    }
  } catch {
    // fall through
  }

  Alert.alert('Unable to Open', fallbackMessage ?? `Could not open ${url}.`, [
    { text: 'OK', style: 'cancel' },
  ]);
  return false;
}

export async function openMail(
  email: string,
  subject: string,
  body?: string,
  options?: { silentOnFailure?: boolean },
): Promise<boolean> {
  const encodedSubject = encodeURIComponent(subject);
  const normalizedBody = body ? body.replace(/\r?\n/g, '\r\n') : '';
  const bodyParam = normalizedBody ? `&body=${encodeURIComponent(normalizedBody)}` : '';
  const url = `mailto:${email}?subject=${encodedSubject}${bodyParam}`;
  const fallback =
    Platform.OS === 'ios'
      ? `No email account is configured. Email us at ${email}.`
      : `No email app is available. Email us at ${email}.`;

  // Android 11+ hides mail handlers from canOpenURL() without a manifest <queries> entry,
  // whereas startActivity (Linking.openURL) resolves them directly and throws only if none exist.
  if (Platform.OS === 'android') {
    try {
      await Linking.openURL(url);
      return true;
    } catch {
      if (!options?.silentOnFailure) {
        Alert.alert('Unable to Open', fallback, [{ text: 'OK', style: 'cancel' }]);
      }
      return false;
    }
  }

  if (options?.silentOnFailure) {
    try {
      const supported = await Linking.canOpenURL(url);
      if (supported) {
        await Linking.openURL(url);
        return true;
      }
    } catch {
      // fall through
    }
    return false;
  }

  return openExternal(url, fallback);
}
