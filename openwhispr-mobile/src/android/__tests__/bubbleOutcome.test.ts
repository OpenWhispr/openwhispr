// Forked unchanged in src/android/shared: one module for both paths in this test.
jest.mock('@/lib/accountRequiredError', () =>
  jest.requireActual('@/android/shared/lib/accountRequiredError'),
);
jest.mock('@/services/transcription/wordLimit', () =>
  jest.requireActual('@/android/shared/services/transcription/wordLimit'),
);
import { bubbleFailure, bubbleMode } from '../bubbleOutcome';
import { WordLimitError } from '@/services/transcription/wordLimit';
import { AccountRequiredError } from '@/lib/accountRequiredError';
import { ProviderExecutionError } from '../providers/ProviderExecutionError';
import { statusError } from '../providers/http';

// The shared provider client (what jest resolves for @/services/providers/ProviderExecution) defines
// its own class of the same name, so the own-key check can't rely on instanceof.
class SharedProviderExecutionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly options: { status?: number },
  ) {
    super(message);
    this.name = 'ProviderExecutionError';
  }
  get status() {
    return this.options.status;
  }
}

const messages = {
  noSpeech: 'We didn’t hear anything.',
  speechDownloadNeeded: 'Download the speech model.',
  textDownloadNeeded: 'Download the text model.',
};

describe('bubbleFailure: each failure gets its own status tab', () => {
  it.each([
    ['silence the recorder flagged', new Error('anything'), true, 'no-speech', false],
    ['silence the pipeline found', new Error(messages.noSpeech), false, 'no-speech', false],
    ['silence the server found', new Error('No speech detected'), false, 'no-speech', false],
    [
      'the weekly word limit',
      new WordLimitError('Weekly word limit reached'),
      false,
      'out-of-words',
      false,
    ],
    [
      'a 429 from another transport',
      Object.assign(new Error('Too many'), { status: 429 }),
      false,
      'out-of-words',
      false,
    ],
    ['a guest refused by the server', new AccountRequiredError(), false, 'sign-in', false],
    [
      'a signed-out 401',
      new Error('Session expired. Please sign in again.'),
      false,
      'sign-in',
      false,
    ],
    [
      'the app refusing a guest',
      new Error('Sign in to use dictation with cloud processing.'),
      false,
      'sign-in',
      false,
    ],
    [
      'an anonymous session',
      new Error('Create an account to use dictation with cloud processing.'),
      false,
      'sign-in',
      false,
    ],
    [
      'a missing speech model',
      new Error(messages.speechDownloadNeeded),
      false,
      'model-needed',
      false,
    ],
    ['a missing text model', new Error(messages.textDownloadNeeded), false, 'model-needed', false],
    ['no network', new TypeError('Network request failed'), false, 'offline', true],
    ['a timeout', new Error('The request timed out'), false, 'offline', true],
    ['anything else', new Error('Server error 500'), false, 'failed', true],
    // The person's own key: its 401 and 429 are never OpenWhispr's sign-in or words.
    ['an own key refused', statusError('OpenAI', 401), false, 'key-problem', true],
    ['an own key forbidden', statusError('OpenAI', 403), false, 'key-problem', true],
    ['an own key out of credit', statusError('OpenAI', 402), false, 'out-of-credit', true],
    [
      'an own key out of quota, reported as a 401 (ElevenLabs)',
      new ProviderExecutionError('PROVIDER_QUOTA_EXCEEDED', 'ElevenLabs quota exceeded.', {
        status: 401,
      }),
      false,
      'out-of-credit',
      true,
    ],
    [
      "the shared client's own-key error, a separate class",
      new SharedProviderExecutionError('INVALID_CREDENTIAL', 'Refused.', { status: 401 }),
      false,
      'key-problem',
      true,
    ],
    [
      "the shared client's rate limit is never out of words",
      new SharedProviderExecutionError('PROVIDER_RATE_LIMITED', 'Slow down.', { status: 429 }),
      false,
      'failed',
      true,
    ],
    ['an own key rate limited', statusError('OpenAI', 429), false, 'failed', true],
    ['an own key provider down', statusError('OpenAI', 503), false, 'failed', true],
    [
      'any other own-key 401',
      new ProviderExecutionError('PROVIDER_REQUEST_FAILED', 'Refused.', { status: 401 }),
      false,
      'failed',
      true,
    ],
  ])('%s', (_name, error, noSpeech, message, keep) => {
    expect(bubbleFailure(error, noSpeech, messages)).toEqual({ message, keep });
  });
});

describe('bubbleMode', () => {
  it('passes the menu modes through and dictates otherwise', () => {
    expect(bubbleMode('write', '')).toBe('write');
    expect(bubbleMode('translate', 'x')).toBe('translate');
    expect(bubbleMode('edit', 'x')).toBe('edit');
    expect(bubbleMode('edit', '')).toBe('write');
    expect(bubbleMode('dictate', 'x')).toBe('dictate');
    expect(bubbleMode(undefined, '')).toBe('dictate');
  });
});
