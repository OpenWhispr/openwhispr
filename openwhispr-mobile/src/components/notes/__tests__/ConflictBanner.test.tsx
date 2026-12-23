import { fireEvent, render } from '@testing-library/react-native';
import { ConflictBanner } from '../ConflictBanner';

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));

const renderBanner = (props: Partial<React.ComponentProps<typeof ConflictBanner>> = {}) =>
  render(
    <ConflictBanner
      mine={{ editedAt: null, title: 'Mine', content: 'My text' }}
      server={{ editedAt: null, title: 'Theirs', content: 'Their text' }}
      canUseServerCopy
      onKeepMine={jest.fn()}
      onUseServer={jest.fn()}
      onKeepBoth={jest.fn()}
      {...props}
    />,
  );

describe('ConflictBanner', () => {
  it('renders the conflict message, both versions and all three actions', () => {
    const { getByText, getByTestId } = renderBanner();

    expect(getByText('This note was edited on another device.')).toBeTruthy();
    expect(getByText('My text')).toBeTruthy();
    expect(getByText('Their text')).toBeTruthy();
    expect(getByTestId('conflict-banner-keep-mine')).toBeTruthy();
    expect(getByTestId('conflict-banner-use-server')).toBeTruthy();
    expect(getByTestId('conflict-banner-keep-both')).toBeTruthy();
  });

  it('falls back to the title, then says there is no text', () => {
    const { getByText } = renderBanner({
      mine: { editedAt: null, title: 'Only a title', content: '  ' },
      server: { editedAt: null, title: null, content: '' },
    });

    expect(getByText('Only a title')).toBeTruthy();
    expect(getByText('No text')).toBeTruthy();
  });

  it('hides the server version and the actions that need it when the payload failed to parse', () => {
    const { queryByTestId, getByTestId } = renderBanner({ server: null, canUseServerCopy: false });

    expect(getByTestId('conflict-banner-keep-mine')).toBeTruthy();
    expect(queryByTestId('conflict-banner-server')).toBeNull();
    expect(queryByTestId('conflict-banner-use-server')).toBeNull();
    expect(queryByTestId('conflict-banner-keep-both')).toBeNull();
  });

  it.each([
    ['conflict-banner-keep-mine', 'onKeepMine'],
    ['conflict-banner-use-server', 'onUseServer'],
    ['conflict-banner-keep-both', 'onKeepBoth'],
  ] as const)('%s calls only %s', (testID, handler) => {
    const handlers = { onKeepMine: jest.fn(), onUseServer: jest.fn(), onKeepBoth: jest.fn() };
    const { getByTestId } = renderBanner(handlers);

    fireEvent.press(getByTestId(testID));

    for (const [name, mock] of Object.entries(handlers)) {
      expect(mock).toHaveBeenCalledTimes(name === handler ? 1 : 0);
    }
  });

  it('hides Keep both when the server version is a deletion', () => {
    const { getByTestId, queryByTestId, getByText } = renderBanner({
      server: { editedAt: null, title: 'Theirs', content: '', deleted: true },
      canUseServerCopy: true,
    });

    expect(getByText('Deleted')).toBeTruthy();
    expect(getByTestId('conflict-banner-keep-mine')).toBeTruthy();
    expect(getByTestId('conflict-banner-use-server')).toBeTruthy();
    expect(queryByTestId('conflict-banner-keep-both')).toBeNull();
  });

  it('previews enhancedContent when raw content is empty and parses SQLite timestamps', () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-23T12:00:00Z'));
    const { getByText } = renderBanner({
      mine: {
        editedAt: '2026-12-23 11:00:00',
        title: 'Weekly sync',
        content: '',
        enhancedContent: 'Local summary text',
      },
      server: {
        editedAt: '2026-12-23T11:30:00+00:00',
        title: 'Weekly sync',
        content: '',
        enhancedContent: 'Server summary text',
      },
    });

    expect(getByText('This device · 1h ago')).toBeTruthy();
    expect(getByText('Local summary text')).toBeTruthy();
    expect(getByText('Server copy · 30m ago')).toBeTruthy();
    expect(getByText('Server summary text')).toBeTruthy();
    jest.restoreAllMocks();
  });
});
