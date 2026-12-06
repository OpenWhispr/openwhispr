import { fireEvent, render } from '@testing-library/react-native';
import type { ChatSuggestion } from '@/lib/chat/chatSuggestions';
import { ChatConversationRow } from '../ChatConversationRow';
import { ChatErrorRow } from '../ChatErrorRow';
import { ChatSuggestionChips } from '../ChatSuggestionChips';
import { ChatTranscribingBubble } from '../ChatTranscribingBubble';
import { ChatUserBubble } from '../ChatUserBubble';
import { ChatWatermark } from '../ChatWatermark';

jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View },
  Easing: { inOut: jest.fn(), ease: jest.fn(), linear: jest.fn() },
  cancelAnimation: jest.fn(),
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => false,
  useSharedValue: (initial: number) => ({ value: initial }),
  withRepeat: jest.fn(),
  withTiming: jest.fn(),
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
let mockInsets = { top: 0, right: 0, bottom: 0, left: 0 };
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => mockInsets,
}));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/OpenWhisprMark', () => ({ OpenWhisprMark: () => null }));

describe('chat components', () => {
  it('ChatErrorRow wires Retry and Edit question', () => {
    const onRetry = jest.fn();
    const onEdit = jest.fn();
    const { getByText, getByLabelText } = render(
      <ChatErrorRow message="No connection." disabled={false} onRetry={onRetry} onEdit={onEdit} />,
    );
    expect(getByText('Couldn’t get an answer')).toBeTruthy();
    expect(getByText('No connection. Your question is saved.')).toBeTruthy();
    fireEvent.press(getByLabelText('Retry'));
    fireEvent.press(getByLabelText('Edit question'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it('ChatErrorRow words a stopped or unanswered question without blaming anything', () => {
    const stopped = render(
      <ChatErrorRow reason="stopped" disabled={false} onRetry={jest.fn()} onEdit={jest.fn()} />,
    );
    expect(stopped.getByText('Stopped')).toBeTruthy();
    expect(stopped.getByText('Your question is saved.')).toBeTruthy();
    expect(stopped.queryByText('Couldn’t get an answer')).toBeNull();
    expect(stopped.getByLabelText('Retry')).toBeTruthy();
    stopped.unmount();

    const unanswered = render(
      <ChatErrorRow reason="unanswered" disabled={false} onRetry={jest.fn()} onEdit={jest.fn()} />,
    );
    expect(unanswered.getByText('Not answered')).toBeTruthy();
    expect(unanswered.getByLabelText('Edit question')).toBeTruthy();
  });

  it('ChatErrorRow ignores presses while disabled', () => {
    const onRetry = jest.fn();
    const onEdit = jest.fn();
    const { getByLabelText } = render(
      <ChatErrorRow message="No connection." disabled onRetry={onRetry} onEdit={onEdit} />,
    );
    expect(getByLabelText('Retry').props.accessibilityState).toEqual({ disabled: true });
    fireEvent.press(getByLabelText('Retry'));
    fireEvent.press(getByLabelText('Edit question'));
    expect(onRetry).not.toHaveBeenCalled();
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('ChatTranscribingBubble shows the elapsed audio time', () => {
    const { getByText } = render(<ChatTranscribingBubble elapsedSeconds={83} />);
    expect(getByText('Transcribing 1:23 of audio')).toBeTruthy();
  });

  it('ChatSuggestionChips sends the pressed suggestion and honours disabled', () => {
    const suggestion: ChatSuggestion = {
      label: 'Prep me for Design review',
      prompt: 'Prep me for "Design review" at 11:00 AM.',
    };
    const onPress = jest.fn();
    const enabled = render(
      <ChatSuggestionChips suggestions={[suggestion]} onPress={onPress} disabled={false} />,
    );
    fireEvent.press(enabled.getByText('Prep me for Design review'));
    expect(onPress).toHaveBeenCalledWith(suggestion);

    onPress.mockClear();
    const disabled = render(
      <ChatSuggestionChips suggestions={[suggestion]} onPress={onPress} disabled />,
    );
    fireEvent.press(disabled.getByText('Prep me for Design review'));
    expect(onPress).not.toHaveBeenCalled();
  });

  it('ChatSuggestionChips wraps in a wide window and scrolls on a phone', () => {
    const suggestions: ChatSuggestion[] = [
      { label: 'Summarize my meetings this week', prompt: 'Summarize my meetings this week' },
      { label: 'What did I decide recently?', prompt: 'What did I decide recently?' },
    ];
    const ReactNative = require('react-native');
    const dimensions = jest.spyOn(ReactNative, 'useWindowDimensions');
    try {
      dimensions.mockReturnValue({ width: 951, height: 669, scale: 3, fontScale: 1 });
      const wide = render(
        <ChatSuggestionChips suggestions={suggestions} onPress={jest.fn()} disabled={false} />,
      );
      expect(wide.getByTestId('chat-suggestion-chips-wrapped')).toBeTruthy();

      dimensions.mockReturnValue({ width: 402, height: 874, scale: 3, fontScale: 1 });
      const phone = render(
        <ChatSuggestionChips suggestions={suggestions} onPress={jest.fn()} disabled={false} />,
      );
      expect(phone.queryByTestId('chat-suggestion-chips-wrapped')).toBeNull();
      expect(phone.getByText('What did I decide recently?')).toBeTruthy();

      // Side insets reducing available width to <= 672pt keep the horizontal scroll layout.
      mockInsets = { top: 0, right: 76, bottom: 0, left: 0 };
      dimensions.mockReturnValue({ width: 700, height: 669, scale: 3, fontScale: 1 });
      const insetConstrained = render(
        <ChatSuggestionChips suggestions={suggestions} onPress={jest.fn()} disabled={false} />,
      );
      expect(insetConstrained.queryByTestId('chat-suggestion-chips-wrapped')).toBeNull();
    } finally {
      mockInsets = { top: 0, right: 0, bottom: 0, left: 0 };
      dimensions.mockRestore();
    }
  });

  it('ChatConversationRow shows title, preview and opens on press', () => {
    const onPress = jest.fn();
    const { getByText } = render(
      <ChatConversationRow
        conversation={{
          id: 'c1',
          title: 'Pricing',
          preview: 'You agreed on $40',
          createdAt: 0,
          updatedAt: Date.now(),
        }}
        onPress={onPress}
      />,
    );
    expect(getByText('You agreed on $40')).toBeTruthy();
    fireEvent.press(getByText('Pricing'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('renders the user bubble and the watermark', () => {
    const { getByText } = render(
      <>
        <ChatWatermark />
        <ChatUserBubble text="What did we decide?" />
      </>,
    );
    expect(getByText('What did we decide?')).toBeTruthy();
  });
});
