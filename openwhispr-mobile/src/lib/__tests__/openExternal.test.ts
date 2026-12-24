import { Alert, Linking } from 'react-native';
import { openMail } from '@/lib/openExternal';

describe('openMail', () => {
  const canOpenSpy = jest.spyOn(Linking, 'canOpenURL');
  const openUrlSpy = jest.spyOn(Linking, 'openURL');
  const alertSpy = jest.spyOn(Alert, 'alert');

  beforeEach(() => {
    jest.clearAllMocks();
    canOpenSpy.mockResolvedValue(true);
    openUrlSpy.mockResolvedValue(undefined);
    alertSpy.mockImplementation(() => {});
  });

  afterAll(() => {
    canOpenSpy.mockRestore();
    openUrlSpy.mockRestore();
    alertSpy.mockRestore();
  });

  it('opens mailto without body when body is omitted', async () => {
    await expect(openMail('support@openwhispr.com', 'OpenWhispr Billing Support')).resolves.toBe(
      true,
    );
    expect(openUrlSpy).toHaveBeenCalledWith(
      'mailto:support@openwhispr.com?subject=OpenWhispr%20Billing%20Support',
    );
  });

  it('includes an encoded body query parameter when provided', async () => {
    await expect(
      openMail('support@openwhispr.com', 'OpenWhispr feedback', '\n\n---\nApp version: 1.5.0'),
    ).resolves.toBe(true);
    expect(openUrlSpy).toHaveBeenCalledWith(
      'mailto:support@openwhispr.com?subject=OpenWhispr%20feedback&body=%0A%0A---%0AApp%20version%3A%201.5.0',
    );
  });
});
