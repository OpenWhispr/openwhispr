import React from 'react';
import { Switch } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { DictationAgentScreen } from '../DictationAgentScreen';

let mockActiveMode = 'providers';
let mockConfig: Record<string, unknown> = { defaultMode: 'providers' };
const mockUpdateConfig = jest.fn();

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/hooks/useConfigToggle', () => ({ useConfigToggle: () => jest.fn() }));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (state: unknown) => unknown) =>
    selector({ config: mockConfig, updateConfig: mockUpdateConfig }),
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: (selector: (state: unknown) => unknown) =>
    selector({ activeMode: mockActiveMode }),
}));

let mockUser: { isAnonymous: boolean } | null = { isAnonymous: false };
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) => selector({ user: mockUser }),
}));

const NOTICE = /skips the voice assistant until you choose a provider for it in AI Models/;

beforeEach(() => {
  jest.clearAllMocks();
  mockActiveMode = 'providers';
  mockConfig = { defaultMode: 'providers' };
  mockUser = { isAnonymous: false };
});

describe('Use My Notes and Calendar', () => {
  const AGENT = { agent: { mode: 'openwhispr' } };
  const useNotesSwitch = () => screen.UNSAFE_getAllByType(Switch)[2];

  it('is on by default for a signed-in account', () => {
    mockActiveMode = 'cloud';
    mockConfig = { defaultMode: 'cloud', inference: AGENT };
    render(<DictationAgentScreen />);

    expect(useNotesSwitch().props.value).toBe(true);
    expect(useNotesSwitch().props.disabled).toBe(false);
    expect(screen.getByText(/Private notes are never sent/)).toBeTruthy();
  });

  it('shows off once switched off, and can be switched back', () => {
    mockActiveMode = 'cloud';
    mockConfig = { defaultMode: 'cloud', inference: AGENT, dictationAgentUseNotes: false };
    render(<DictationAgentScreen />);

    expect(useNotesSwitch().props.value).toBe(false);
    expect(useNotesSwitch().props.disabled).toBe(false);
  });

  it.each([
    ['in Local Mode', 'private', {}, { isAnonymous: false }, /Not available in Local Mode/],
    ['signed out', 'cloud', {}, null, /Sign in to let your assistant/],
    ['with Chat off', 'cloud', { noteChatEnabled: false }, { isAnonymous: false }, /Turn on Chat/],
  ])('is off and says why %s', (_label, mode, config, user, reason) => {
    mockActiveMode = mode;
    mockConfig = { defaultMode: mode, inference: AGENT, ...config };
    mockUser = user;
    render(<DictationAgentScreen />);

    expect(useNotesSwitch().props.value).toBe(false);
    expect(useNotesSwitch().props.disabled).toBe(true);
    expect(screen.getByText(reason)).toBeTruthy();
  });
});

it('does not look enabled while Bring Your Own Key skips the voice assistant', () => {
  render(<DictationAgentScreen />);
  expect(screen.getByText(NOTICE)).toBeTruthy();
  expect(screen.UNSAFE_getAllByType(Switch).every((toggle) => toggle.props.disabled)).toBe(true);
});

it('is enabled once the voice assistant has a Bring Your Own Key selection', () => {
  mockConfig = {
    defaultMode: 'providers',
    inference: { agent: { mode: 'providers', providerId: 'groq', modelId: 'llama' } },
  };
  render(<DictationAgentScreen />);
  expect(screen.queryByText(NOTICE)).not.toBeOnTheScreen();
  expect(screen.UNSAFE_getAllByType(Switch).some((toggle) => toggle.props.disabled)).toBe(false);
});

// The voice assistant runs its own selection, so Local Mode leaves it on.
it('keeps the voice assistant on in Local Mode', () => {
  mockActiveMode = 'private';
  mockConfig = { defaultMode: 'private', dictationAgentEnabled: true };
  render(<DictationAgentScreen />);
  // Only the notes switch mentions Local Mode; nothing says the assistant itself is skipped.
  expect(screen.queryByText(/skips the voice assistant/)).not.toBeOnTheScreen();
  const [enable] = screen.UNSAFE_getAllByType(Switch);
  expect(enable.props.value).toBe(true);
  expect(enable.props.disabled).toBe(false);
});

it('switches only the voice assistant, keeping note chat as it was', () => {
  mockConfig = {
    defaultMode: 'providers',
    inference: { agent: { mode: 'providers', providerId: 'groq', modelId: 'llama' } },
  };
  render(<DictationAgentScreen />);
  expect(screen.queryByText(/Also turns note chat/)).toBeNull();
  fireEvent(screen.UNSAFE_getAllByType(Switch)[0], 'valueChange', false);
  expect(mockUpdateConfig).toHaveBeenCalledWith({ dictationAgentEnabled: false });
});

// The voice assistant is the keyboard's compose wand; saying its name while dictating gives no
// command.
it('describes the wand, not a spoken command', () => {
  render(<DictationAgentScreen />);
  expect(screen.getByText(/Tap the wand on the OpenWhispr keyboard/)).toBeTruthy();
  expect(screen.getByText(/Saying its name while dictating gives no command/)).toBeTruthy();
  // The switch reads off wherever the assistant can't run, though the keyboard still shows the
  // wand there (dimmed in Local Mode), so it describes using the wand rather than showing it.
  expect(screen.getByText('Use the wand on the OpenWhispr keyboard.')).toBeTruthy();
  expect(screen.queryByText(/rewrites what you said/)).toBeNull();
});
