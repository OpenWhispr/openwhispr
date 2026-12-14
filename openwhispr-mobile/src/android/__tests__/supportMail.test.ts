import { Linking } from 'react-native';
import { openMail } from '@/android/shared/lib/openExternal';
import { buildSupportMailBody } from '@/android/lib/supportMail';

describe('Android Get help email draft', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('formats version, build, Android release, and phone model above two blank lines', () => {
    expect(
      buildSupportMailBody({
        version: '1.2.6',
        build: '66',
        release: '16',
        manufacturer: 'samsung',
        model: 'SM-A736B',
      }),
    ).toBe('OpenWhispr 1.2.6 (66) · Android 16 · samsung SM-A736B\n---\n\n');
  });

  it('does not repeat the manufacturer when the model already starts with it', () => {
    expect(
      buildSupportMailBody({
        version: '1.2.6',
        build: null,
        release: '16',
        manufacturer: 'Google',
        model: 'Google Pixel 9',
      }),
    ).toBe('OpenWhispr 1.2.6 · Android 16 · Google Pixel 9\n---\n\n');
  });

  it('returns undefined when no version or device fields are present', () => {
    expect(buildSupportMailBody({})).toBeUndefined();
  });

  it('encodes an optional body into the mailto URL without changing subject-only calls', async () => {
    const canOpen = jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true);
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);

    await openMail('support@openwhispr.com', 'Android support');
    expect(canOpen).toHaveBeenLastCalledWith(
      'mailto:support@openwhispr.com?subject=Android%20support',
    );

    const body = 'OpenWhispr 1.2.6 (66) · Android 16 · samsung SM-A736B\n---\n\n';
    await openMail('support@openwhispr.com', 'Android support', body);
    expect(open).toHaveBeenLastCalledWith(
      `mailto:support@openwhispr.com?subject=Android%20support&body=${encodeURIComponent(body)}`,
    );
  });
});
