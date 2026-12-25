import { Alert, Linking, Platform } from 'react-native';
import { openMail } from '@/lib/openExternal';

describe('openMail', () => {
  let canOpenSpy: jest.SpyInstance;
  let openUrlSpy: jest.SpyInstance;
  let alertSpy: jest.SpyInstance;
  const originalOs = Platform.OS;

  beforeEach(() => {
    canOpenSpy = jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true);
    openUrlSpy = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  });

  afterEach(() => {
    canOpenSpy.mockRestore();
    openUrlSpy.mockRestore();
    alertSpy.mockRestore();
    Object.defineProperty(Platform, 'OS', { value: originalOs, configurable: true });
  });

  it('opens mailto without body when body is omitted or empty', async () => {
    await expect(openMail('support@openwhispr.com', 'OpenWhispr Billing Support')).resolves.toBe(
      true,
    );
    expect(openUrlSpy).toHaveBeenCalledWith(
      'mailto:support@openwhispr.com?subject=OpenWhispr%20Billing%20Support',
    );

    await expect(openMail('support@openwhispr.com', 'OpenWhispr feedback', '')).resolves.toBe(true);
    expect(openUrlSpy).toHaveBeenLastCalledWith(
      'mailto:support@openwhispr.com?subject=OpenWhispr%20feedback',
    );
  });

  it('normalizes line breaks to CRLF and encodes the body parameter', async () => {
    await expect(
      openMail('support@openwhispr.com', 'OpenWhispr feedback', '\n\n---\nApp version: 1.5.0'),
    ).resolves.toBe(true);
    expect(openUrlSpy).toHaveBeenCalledWith(
      'mailto:support@openwhispr.com?subject=OpenWhispr%20feedback&body=%0D%0A%0D%0A---%0D%0AApp%20version%3A%201.5.0',
    );
  });

  it('shows fallback alert on failure unless silentOnFailure is true', async () => {
    canOpenSpy.mockResolvedValueOnce(false);
    await expect(openMail('support@openwhispr.com', 'Help')).resolves.toBe(false);
    expect(alertSpy).toHaveBeenCalledWith(
      'Unable to Open',
      expect.stringContaining('support@openwhispr.com'),
      expect.any(Array),
    );

    alertSpy.mockClear();
    canOpenSpy.mockResolvedValueOnce(false);
    await expect(
      openMail('support@openwhispr.com', 'Help', undefined, { silentOnFailure: true }),
    ).resolves.toBe(false);
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('calls Linking.openURL directly on Android without canOpenURL and alerts on failure', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });

    await expect(openMail('support@openwhispr.com', 'Help')).resolves.toBe(true);
    expect(canOpenSpy).not.toHaveBeenCalled();
    expect(openUrlSpy).toHaveBeenCalledWith('mailto:support@openwhispr.com?subject=Help');

    openUrlSpy.mockRejectedValueOnce(new Error('No Activity found'));
    await expect(openMail('support@openwhispr.com', 'Help')).resolves.toBe(false);
    expect(alertSpy).toHaveBeenCalledWith(
      'Unable to Open',
      'No email app is available. Email us at support@openwhispr.com.',
      expect.any(Array),
    );

    alertSpy.mockClear();
    openUrlSpy.mockRejectedValueOnce(new Error('No Activity found'));
    await expect(
      openMail('support@openwhispr.com', 'Help', undefined, { silentOnFailure: true }),
    ).resolves.toBe(false);
    expect(alertSpy).not.toHaveBeenCalled();
  });
});
