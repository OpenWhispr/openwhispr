import { Alert, type AlertButton } from 'react-native';
import { alertMeetingLimitReached, isMeetingLimitError } from '@/lib/notes/meetingLimit';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({ router: { push: (...args: unknown[]) => mockPush(...args) } }));

describe('isMeetingLimitError', () => {
  it.each([
    [Object.assign(new Error('x'), { code: 'MEETING_LIMIT_REACHED' }), true],
    [Object.assign(new Error('x'), { code: 'LIMIT_REACHED', status: 429 }), false],
    [new Error('MEETING_LIMIT_REACHED'), false],
    [null, false],
  ])('%p -> %s', (error, expected) => {
    expect(isMeetingLimitError(error)).toBe(expected);
  });
});

describe('alertMeetingLimitReached', () => {
  it('offers the upgrade and opens billing only when it is chosen', () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);

    alertMeetingLimitReached();

    const [title, , buttons] = alert.mock.calls[0] as [string, string, AlertButton[]];
    expect(title).toBe('Monthly meeting limit reached');
    expect(buttons.map((button) => button.text)).toEqual(['Not now', 'Upgrade']);
    expect(mockPush).not.toHaveBeenCalled();
    buttons[1].onPress?.();
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/(account)',
      params: { superwallPlacement: 'account_billing_open' },
    });
    alert.mockRestore();
  });
});
