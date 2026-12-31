import {
  startKeyboardAgentSync,
  snapshotKeyboardAgentRequest,
  readKeyboardAgentJob,
  readKeyboardAgentDraft,
  clearKeyboardAgentJob,
  writeKeyboardAgentResult,
  consumeKeyboardAgentAction,
  isKeyboardAgentCancelled,
  hideKeyboardAgentHints,
  enableOnboardingAgentTry,
} from '@/lib/keyboardAgentSync';
import type { KeyboardAgentJob, KeyboardAgentResult } from '@/lib/keyboardAgentSync';
import { useConfigStore } from '@/store/useConfigStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';

const store: Record<string, string> = {};

jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => {
      store[key] = value;
      return true;
    },
    removeItem: (key: string) => {
      delete store[key];
      return true;
    },
  },
  APP_GROUP_KEYS: {
    KEYBOARD_AGENT_ENABLED: 'keyboard_agent_enabled',
    KEYBOARD_AGENT_APPLICABLE: 'keyboard_agent_applicable',
    KEYBOARD_AGENT_NAME: 'keyboard_agent_name',
    KEYBOARD_AGENT_SHARE_CONTEXT: 'keyboard_agent_share_context',
    KEYBOARD_AGENT_REQUEST: 'keyboard_agent_request',
    KEYBOARD_AGENT_JOB: 'keyboard_agent_job',
    KEYBOARD_AGENT_RESULT: 'keyboard_agent_result',
    KEYBOARD_AGENT_ACTION: 'keyboard_agent_action',
    KEYBOARD_AGENT_ACTION_AT_MS: 'keyboard_agent_action_at_ms',
    KEYBOARD_AGENT_HINTS_HIDDEN_UNTIL_MS: 'keyboard_agent_hints_hidden_until_ms',
    KEYBOARD_CANCEL_REQUESTED: 'keyboard_cancel_requested',
    KEYBOARD_DICTATION_TONE: 'keyboard_dictation_tone',
    KEYBOARD_STYLE_RULES: 'keyboard_style_rules',
    KEYBOARD_ACTIVE_STYLE_RULE_ID: 'keyboard_active_style_rule_id',
  },
}));

let mockAppStateListener: ((state: string) => void) | undefined;
jest.mock('react-native', () => ({
  Platform: require('./reactNativePlatformMock').mockIosPlatform,
  AppState: {
    addEventListener: (_type: string, listener: (state: string) => void) => {
      mockAppStateListener = listener;
      return {
        remove: () => {
          if (mockAppStateListener === listener) mockAppStateListener = undefined;
        },
      };
    },
  },
}));

jest.mock('@/services/storage/StorageService', () => ({
  StorageService: { saveConfig: jest.fn(async () => {}) },
}));

jest.mock('@/lib/uuid', () => ({
  randomUUID: jest.fn(() => 'test-uuid-1234'),
}));

jest.mock('@/store/useAuthStore', () => {
  const { create } = jest.requireActual('zustand');
  return { useAuthStore: create(() => ({ user: null, isInitialized: true })) };
});

const { useAuthStore: mockAuthStore } = jest.requireMock('@/store/useAuthStore') as {
  useAuthStore: {
    setState: (state: {
      user?: { id: string; isAnonymous: boolean } | null;
      isInitialized?: boolean;
    }) => void;
  };
};
const ACCOUNT = { id: 'u', isAnonymous: false };

beforeEach(() => {
  for (const key of Object.keys(store)) delete store[key];
  jest.clearAllMocks();
  mockAuthStore.setState({ user: ACCOUNT, isInitialized: true });
});

// ─── Mirror keys ───────────────────────────────────────────────────────────────

describe('startKeyboardAgentSync mirror keys', () => {
  it('writes enabled=1 when dictationAgentEnabled is true', () => {
    useConfigStore.setState({
      config: { defaultMode: 'cloud', dictationAgentEnabled: true } as any,
    });
    useProcessingModeStore.setState({ activeMode: 'cloud' });

    const stop = startKeyboardAgentSync();
    expect(store.keyboard_agent_enabled).toBe('1');
    stop();
  });

  it('writes enabled=0 when dictationAgentEnabled is false', () => {
    useConfigStore.setState({
      config: { defaultMode: 'cloud', dictationAgentEnabled: false } as any,
    });
    useProcessingModeStore.setState({ activeMode: 'cloud' });

    const stop = startKeyboardAgentSync();
    expect(store.keyboard_agent_enabled).toBe('0');
    stop();
  });

  it('writes applicable=1 in cloud mode with agent enabled', () => {
    useConfigStore.setState({
      config: { defaultMode: 'cloud', dictationAgentEnabled: true } as any,
    });
    useProcessingModeStore.setState({ activeMode: 'cloud' });

    const stop = startKeyboardAgentSync();
    expect(store.keyboard_agent_applicable).toBe('1');
    stop();
  });

  it('temporarily enables applicable=1 for an anonymous user during onboarding live try', () => {
    mockAuthStore.setState({ user: { id: 'anon', isAnonymous: true } });
    useConfigStore.setState({
      config: { defaultMode: 'cloud', dictationAgentEnabled: true } as any,
    });
    useProcessingModeStore.setState({ activeMode: 'cloud' });

    const stop = startKeyboardAgentSync();
    expect(store.keyboard_agent_applicable).toBe('0');

    const restore = enableOnboardingAgentTry();
    expect(store.keyboard_agent_applicable).toBe('1');

    restore();
    expect(store.keyboard_agent_applicable).toBe('0');
    stop();
  });

  // The voice assistant runs its own selection in every mode, Local Mode included.
  it('writes applicable=1 in Local Mode for a signed-in account', () => {
    useConfigStore.setState({
      config: { defaultMode: 'private', dictationAgentEnabled: true } as any,
    });
    useProcessingModeStore.setState({ activeMode: 'private' });

    const stop = startKeyboardAgentSync();
    expect(store.keyboard_agent_applicable).toBe('1');
    stop();
  });

  // Cloud refuses the voice assistant without an account; its own provider needs none.
  it('writes applicable=0 without an account unless the voice assistant has a provider', () => {
    mockAuthStore.setState({ user: { id: 'a', isAnonymous: true } });
    useConfigStore.setState({ config: { defaultMode: 'private' } as any });
    useProcessingModeStore.setState({ activeMode: 'private' });

    const stop = startKeyboardAgentSync();
    expect(store.keyboard_agent_applicable).toBe('0');

    useConfigStore.setState({
      config: {
        defaultMode: 'private',
        inference: { agent: { mode: 'providers', providerId: 'groq', modelId: 'llama' } },
      } as any,
    });
    expect(store.keyboard_agent_applicable).toBe('1');
    stop();
  });

  it('writes applicable=0 in cloud mode when agent disabled', () => {
    useConfigStore.setState({
      config: { defaultMode: 'cloud', dictationAgentEnabled: false } as any,
    });
    useProcessingModeStore.setState({ activeMode: 'cloud' });

    const stop = startKeyboardAgentSync();
    expect(store.keyboard_agent_applicable).toBe('0');
    stop();
  });

  it('preserves prior applicable=1 while auth restoration is pending on launch', () => {
    store.keyboard_agent_applicable = '1';
    mockAuthStore.setState({ user: null, isInitialized: false });
    useConfigStore.setState({
      config: { defaultMode: 'private', dictationAgentEnabled: true } as any,
    });
    useProcessingModeStore.setState({ activeMode: 'private' });

    const stop = startKeyboardAgentSync();
    expect(store.keyboard_agent_enabled).toBe('1');
    expect(store.keyboard_agent_applicable).toBe('1');

    // Once auth settles without a signed-in account, applicable drops to 0.
    mockAuthStore.setState({ user: null, isInitialized: true });
    expect(store.keyboard_agent_applicable).toBe('0');

    // Turning the assistant off writes applicable=0 immediately even before auth initializes.
    store.keyboard_agent_applicable = '1';
    mockAuthStore.setState({ user: null, isInitialized: false });
    useConfigStore.setState({
      config: { defaultMode: 'private', dictationAgentEnabled: false } as any,
    });
    expect(store.keyboard_agent_applicable).toBe('0');
    stop();
  });

  it('writes the agent name from config', () => {
    useConfigStore.setState({
      config: { defaultMode: 'cloud', dictationAgentName: 'Aria' } as any,
    });
    useProcessingModeStore.setState({ activeMode: 'cloud' });

    const stop = startKeyboardAgentSync();
    expect(store.keyboard_agent_name).toBe('Aria');
    stop();
  });

  it('writes default name when dictationAgentName is unset', () => {
    useConfigStore.setState({
      config: { defaultMode: 'cloud' } as any,
    });
    useProcessingModeStore.setState({ activeMode: 'cloud' });

    const stop = startKeyboardAgentSync();
    expect(store.keyboard_agent_name).toBe('OpenWhispr');
    stop();
  });

  it('writes share_context=1 when dictationAgentShareContext is true', () => {
    useConfigStore.setState({
      config: { defaultMode: 'cloud', dictationAgentShareContext: true } as any,
    });
    useProcessingModeStore.setState({ activeMode: 'cloud' });

    const stop = startKeyboardAgentSync();
    expect(store.keyboard_agent_share_context).toBe('1');
    stop();
  });

  it('writes share_context=0 when dictationAgentShareContext is false/unset', () => {
    useConfigStore.setState({
      config: { defaultMode: 'cloud' } as any,
    });
    useProcessingModeStore.setState({ activeMode: 'cloud' });

    const stop = startKeyboardAgentSync();
    expect(store.keyboard_agent_share_context).toBe('0');
    stop();
  });

  it('updates applicable when the user signs in', () => {
    mockAuthStore.setState({ user: null });
    useConfigStore.setState({
      config: { defaultMode: 'cloud', dictationAgentEnabled: true } as any,
    });
    useProcessingModeStore.setState({ activeMode: 'private' });

    const stop = startKeyboardAgentSync();
    expect(store.keyboard_agent_applicable).toBe('0');

    mockAuthStore.setState({ user: ACCOUNT });
    expect(store.keyboard_agent_applicable).toBe('1');
    stop();
  });

  it('updates applicable when the mode changes', () => {
    useConfigStore.setState({
      config: { defaultMode: 'cloud', dictationAgentEnabled: true } as any,
    });
    useProcessingModeStore.setState({ activeMode: 'providers' });

    const stop = startKeyboardAgentSync();
    expect(store.keyboard_agent_applicable).toBe('0');

    useProcessingModeStore.getState().setActiveMode('cloud', true);
    expect(store.keyboard_agent_applicable).toBe('1');
    stop();
  });
});

// ─── Request consumption ───────────────────────────────────────────────────────

describe('snapshotKeyboardAgentRequest', () => {
  it('returns null when no request exists', () => {
    const result = snapshotKeyboardAgentRequest('job-1');
    expect(result).toBeNull();
  });

  it('returns null and clears key for invalid JSON', () => {
    store.keyboard_agent_request = 'not-valid-json{{{';
    const result = snapshotKeyboardAgentRequest('job-1');
    expect(result).toBeNull();
    expect(store.keyboard_agent_request).toBeUndefined();
  });

  it.each([-16_000, 60_000])('drops a request with timestamp offset %i ms', (offset) => {
    const oldMs = Date.now() + offset;
    store.keyboard_agent_request = JSON.stringify({
      kind: 'compose',
      requestedAtMs: oldMs,
    });

    const result = snapshotKeyboardAgentRequest('job-1');
    expect(result).toBeNull();
    expect(store.keyboard_agent_request).toBeUndefined();
  });

  // Native launch no longer wipes the request key (it keeps fresh requests so a
  // cold-launching keyboard tap survives), so these JS checks are the backstop.
  it('returns null and clears a request with no requestedAtMs', () => {
    store.keyboard_agent_request = JSON.stringify({ kind: 'compose' });

    expect(snapshotKeyboardAgentRequest('job-1')).toBeNull();
    expect(store.keyboard_agent_request).toBeUndefined();
    expect(store.keyboard_agent_job).toBeUndefined();
  });

  it('consumes a fresh compose request: new sessionId, job written, request cleared', () => {
    const { randomUUID } = require('@/lib/uuid');
    (randomUUID as jest.Mock).mockReturnValue('new-session-id');

    store.keyboard_agent_request = JSON.stringify({
      kind: 'compose',
      requestedAtMs: Date.now() - 1_000,
      contextBefore: 'hello',
    });

    const job = snapshotKeyboardAgentRequest('job-42') as KeyboardAgentJob;

    expect(job).not.toBeNull();
    expect(job.jobId).toBe('job-42');
    expect(job.sessionId).toBe('new-session-id');
    expect(job.kind).toBe('compose');
    expect(job.contextBefore).toBe('hello');
    expect(store.keyboard_agent_request).toBeUndefined();

    const stored = JSON.parse(store.keyboard_agent_job) as KeyboardAgentJob;
    expect(stored.jobId).toBe('job-42');
    expect(stored.sessionId).toBe('new-session-id');
  });

  it('follow_up reuses the existing sessionId from the request', () => {
    store.keyboard_agent_request = JSON.stringify({
      kind: 'follow_up',
      sessionId: 'existing-session',
      requestedAtMs: Date.now() - 500,
      selectedText: 'some text',
    });

    const job = snapshotKeyboardAgentRequest('job-99') as KeyboardAgentJob;

    expect(job).not.toBeNull();
    expect(job.sessionId).toBe('existing-session');
    expect(job.kind).toBe('follow_up');
    expect(job.selectedText).toBe('some text');
  });

  it('follow_up without sessionId falls back to compose semantics (new sessionId + kind)', () => {
    const { randomUUID } = require('@/lib/uuid');
    (randomUUID as jest.Mock).mockReturnValue('fallback-session');

    store.keyboard_agent_request = JSON.stringify({
      kind: 'follow_up',
      requestedAtMs: Date.now() - 500,
    });

    const job = snapshotKeyboardAgentRequest('job-100') as KeyboardAgentJob;

    expect(job).not.toBeNull();
    expect(job.sessionId).toBe('fallback-session');
    expect(job.kind).toBe('compose');
  });

  it('snapshot carries tone from config store', () => {
    useConfigStore.setState({
      config: { defaultMode: 'cloud', keyboardTone: 'formal' } as any,
    });

    store.keyboard_agent_request = JSON.stringify({
      kind: 'compose',
      requestedAtMs: Date.now() - 500,
    });

    const job = snapshotKeyboardAgentRequest('job-t') as KeyboardAgentJob;
    expect(job.tone).toBe('formal');
  });

  it('is idempotent per jobId: second call returns same job, request consumed once', () => {
    const { randomUUID } = require('@/lib/uuid');
    (randomUUID as jest.Mock).mockReturnValue('idem-session');

    store.keyboard_agent_request = JSON.stringify({
      kind: 'compose',
      requestedAtMs: Date.now() - 500,
    });

    const first = snapshotKeyboardAgentRequest('job-idem') as KeyboardAgentJob;
    expect(store.keyboard_agent_request).toBeUndefined();

    const second = snapshotKeyboardAgentRequest('job-idem') as KeyboardAgentJob;
    expect(second).not.toBeNull();
    expect(second.jobId).toBe(first.jobId);
    expect(second.sessionId).toBe(first.sessionId);
    // randomUUID called exactly once — second call returns the already-written job.
    expect(randomUUID).toHaveBeenCalledTimes(1);
  });
});

// ─── readKeyboardAgentJob ──────────────────────────────────────────────────────

describe('readKeyboardAgentJob', () => {
  it('returns null when nothing is stored', () => {
    expect(readKeyboardAgentJob('job-1')).toBeNull();
  });

  it('returns the job when jobId matches', () => {
    const job: KeyboardAgentJob = {
      jobId: 'job-55',
      sessionId: 'sess-1',
      kind: 'compose',
      requestedAtMs: Date.now(),
      tone: 'default',
    };
    store.keyboard_agent_job = JSON.stringify(job);

    const result = readKeyboardAgentJob('job-55');
    expect(result).not.toBeNull();
    expect(result?.jobId).toBe('job-55');
  });

  it('returns null when jobId mismatches', () => {
    const job: KeyboardAgentJob = {
      jobId: 'job-55',
      sessionId: 'sess-1',
      kind: 'compose',
      requestedAtMs: Date.now(),
      tone: 'default',
    };
    store.keyboard_agent_job = JSON.stringify(job);

    expect(readKeyboardAgentJob('job-99')).toBeNull();
  });

  it('returns null on invalid JSON', () => {
    store.keyboard_agent_job = 'bad json{{{';
    expect(readKeyboardAgentJob('job-1')).toBeNull();
  });
});

// ─── readKeyboardAgentDraft ─────────────────────────────────────────────────

describe('readKeyboardAgentDraft', () => {
  it('returns the version the card shows', () => {
    writeKeyboardAgentResult({
      sessionId: 'sess-1',
      jobId: 'job-1',
      versions: ['first', 'second'],
      activeIndex: 0,
    });
    expect(readKeyboardAgentDraft()).toBe('first');
  });

  // As the keyboard's card picks it (KeyboardViewController.readAgentResult).
  it.each([
    ['the first version without an activeIndex', { versions: ['first', 'second'] }, 'first'],
    ['the last version past the end', { versions: ['first', 'second'], activeIndex: 3 }, 'second'],
    [
      'the first version before the start',
      { versions: ['first', 'second'], activeIndex: -1 },
      'first',
    ],
  ])('returns %s', (_label, result, draft) => {
    store.keyboard_agent_result = JSON.stringify(result);
    expect(readKeyboardAgentDraft()).toBe(draft);
  });

  it.each([
    ['nothing is stored', undefined],
    ['the JSON is invalid', 'bad json{{{'],
    ['the result is not an object', 'null'],
    ['there are no versions', JSON.stringify({ activeIndex: 0 })],
    ['the versions are empty', JSON.stringify({ versions: [], activeIndex: 0 })],
    ['a version is not text', JSON.stringify({ versions: ['first', 2], activeIndex: 0 })],
  ])('returns null when %s', (_label, raw) => {
    delete store.keyboard_agent_result;
    if (raw !== undefined) store.keyboard_agent_result = raw;
    expect(readKeyboardAgentDraft()).toBeNull();
  });
});

// ─── clearKeyboardAgentJob ─────────────────────────────────────────────────────

describe('clearKeyboardAgentJob', () => {
  it('clears only the job key, not the result key', () => {
    store.keyboard_agent_job = JSON.stringify({ jobId: 'j1' });
    store.keyboard_agent_result = JSON.stringify({ versions: ['v1'] });

    clearKeyboardAgentJob();

    expect(store.keyboard_agent_job).toBeUndefined();
    expect(store.keyboard_agent_result).toBe(JSON.stringify({ versions: ['v1'] }));
  });
});

// ─── writeKeyboardAgentResult ─────────────────────────────────────────────────

describe('writeKeyboardAgentResult', () => {
  const readStored = (): KeyboardAgentResult =>
    JSON.parse(store.keyboard_agent_result) as KeyboardAgentResult;

  it('writes what each version is, cut where the versions are', () => {
    writeKeyboardAgentResult({
      sessionId: 'sess-1',
      jobId: 'job-1',
      versions: ['v1', 'v2', 'v3', 'v4', 'v5', 'v6'],
      dispositions: ['answer', 'draft', 'draft', 'draft', 'draft', 'answer'],
      activeIndex: 5,
    });

    expect(readStored().versions).toEqual(['v2', 'v3', 'v4', 'v5', 'v6']);
    expect(readStored().dispositions).toEqual(['draft', 'draft', 'draft', 'draft', 'answer']);
  });

  it('drops them with the versions the payload cap drops', () => {
    writeKeyboardAgentResult({
      sessionId: 'sess-1',
      jobId: 'job-1',
      versions: ['a'.repeat(12_000), 'b'.repeat(12_000), 'c'.repeat(12_000), 'short'],
      dispositions: ['answer', 'draft', 'draft', 'answer'],
      activeIndex: 3,
    });

    expect(readStored().dispositions).toHaveLength(readStored().versions.length);
    expect(readStored().dispositions?.at(-1)).toBe('answer');
    expect(readStored().versions.at(-1)).toBe('short');
  });

  it.each([
    ['none are given', undefined],
    ['they do not line up with the versions', ['answer' as const]],
  ])('writes none when %s, so every version is a draft', (_label, dispositions) => {
    writeKeyboardAgentResult({
      sessionId: 'sess-1',
      jobId: 'job-1',
      versions: ['v1', 'v2'],
      dispositions,
      activeIndex: 1,
    });

    expect(readStored()).not.toHaveProperty('dispositions');
  });

  it('writes a result with versions and stamps updatedAtMs', () => {
    const before = Date.now();
    writeKeyboardAgentResult({
      sessionId: 'sess-1',
      jobId: 'job-1',
      versions: ['Hello world'],
      activeIndex: 0,
    });

    const stored = JSON.parse(store.keyboard_agent_result) as KeyboardAgentResult;
    expect(stored.sessionId).toBe('sess-1');
    expect(stored.jobId).toBe('job-1');
    expect(stored.versions).toEqual(['Hello world']);
    expect(stored.activeIndex).toBe(0);
    expect(stored.updatedAtMs).toBeGreaterThanOrEqual(before);
  });

  it('caps versions at 5, keeping the newest, and adjusts activeIndex', () => {
    // 7 versions, activeIndex 6 (newest). After cap: 5 versions, activeIndex
    // should point at the same logical entry (v7, the last one → index 4).
    writeKeyboardAgentResult({
      sessionId: 's',
      jobId: 'j',
      versions: ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7'],
      activeIndex: 6,
    });

    const stored = JSON.parse(store.keyboard_agent_result) as KeyboardAgentResult;
    expect(stored.versions).toHaveLength(5);
    expect(stored.versions).toEqual(['v3', 'v4', 'v5', 'v6', 'v7']);
    expect(stored.activeIndex).toBe(4);
    expect(stored.activeIndex).toBeLessThanOrEqual(stored.versions.length - 1);
  });

  it('trims oversized version strings without splitting surrogate pairs while preserving multi-paragraph rewrites up to 12,000 chars', () => {
    const multiParagraph = 'Paragraph one.\n\n'.repeat(600); // 9,600 chars
    writeKeyboardAgentResult({
      sessionId: 's',
      jobId: 'j',
      versions: [multiParagraph],
      activeIndex: 0,
    });
    expect((JSON.parse(store.keyboard_agent_result) as KeyboardAgentResult).versions[0]).toBe(
      multiParagraph,
    );

    const longVersion = 'x'.repeat(16_000);
    writeKeyboardAgentResult({
      sessionId: 's',
      jobId: 'j',
      versions: [longVersion],
      activeIndex: 0,
    });

    const stored = JSON.parse(store.keyboard_agent_result) as KeyboardAgentResult;
    expect(stored.versions[0].length).toBe(12_000);

    // Emoji spanning indices 11,999–12,000 must not be split into a lone high surrogate.
    const emojiBoundary = `${'x'.repeat(11_999)}😀trailing`;
    writeKeyboardAgentResult({
      sessionId: 's',
      jobId: 'j',
      versions: [emojiBoundary],
      activeIndex: 0,
    });
    const storedEmoji = JSON.parse(store.keyboard_agent_result) as KeyboardAgentResult;
    expect(storedEmoji.versions[0]).toBe('x'.repeat(11_999));
  });

  it('round-trips through JSON correctly', () => {
    const input = {
      sessionId: 'sess-rt',
      jobId: 'job-rt',
      versions: ['First draft', 'Revised draft'],
      activeIndex: 1,
    };
    writeKeyboardAgentResult(input);

    const stored = JSON.parse(store.keyboard_agent_result) as KeyboardAgentResult;
    expect(stored.sessionId).toBe('sess-rt');
    expect(stored.versions[0]).toBe('First draft');
    expect(stored.versions[1]).toBe('Revised draft');
    expect(stored.activeIndex).toBe(1);
  });

  it('safety-trim loop keeps activeIndex in bounds', () => {
    // Create a payload that exceeds MAX_PAYLOAD_CHARS (36000) so the trim loop fires.
    // Five versions each ~9000 chars → total payload ~45 KB → triggers trim.
    const bigVersion = 'y'.repeat(9_000);
    writeKeyboardAgentResult({
      sessionId: 's',
      jobId: 'j',
      versions: [bigVersion, bigVersion, bigVersion, bigVersion, bigVersion],
      activeIndex: 4,
    });

    const stored = JSON.parse(store.keyboard_agent_result) as KeyboardAgentResult;
    // Some versions were trimmed from the front; activeIndex must be in bounds.
    expect(stored.activeIndex).toBeGreaterThanOrEqual(0);
    expect(stored.activeIndex).toBeLessThanOrEqual(stored.versions.length - 1);
  });

  it('activeIndex is clamped to 0 when all leading versions are dropped', () => {
    // activeIndex pointing at the first version — should clamp to 0 after trim.
    writeKeyboardAgentResult({
      sessionId: 's',
      jobId: 'j',
      versions: ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7'],
      activeIndex: 0,
    });

    const stored = JSON.parse(store.keyboard_agent_result) as KeyboardAgentResult;
    expect(stored.activeIndex).toBeGreaterThanOrEqual(0);
    expect(stored.activeIndex).toBeLessThanOrEqual(stored.versions.length - 1);
  });
});

// ─── consumeKeyboardAgentAction ────────────────────────────────────────────────

describe('consumeKeyboardAgentAction', () => {
  it('returns null when no action is stored', () => {
    expect(consumeKeyboardAgentAction()).toBeNull();
  });

  it('returns a fresh action and clears both keys', () => {
    const atMs = Date.now() - 1_000;
    store.keyboard_agent_action = JSON.stringify({
      type: 'regenerate',
      sessionId: 'sess-1',
      requestId: `${atMs}-uuid`,
      atMs,
    });
    store.keyboard_agent_action_at_ms = String(atMs);

    const action = consumeKeyboardAgentAction();
    expect(action).not.toBeNull();
    expect(action?.type).toBe('regenerate');
    expect(action?.sessionId).toBe('sess-1');
    expect(action?.requestId).toBe(`${atMs}-uuid`);
    expect(store.keyboard_agent_action).toBeUndefined();
    expect(store.keyboard_agent_action_at_ms).toBeUndefined();
  });

  it.each([-16_000, 60_000])('drops a action with timestamp offset %i ms', (offset) => {
    const oldMs = Date.now() + offset;
    store.keyboard_agent_action = JSON.stringify({
      type: 'regenerate',
      sessionId: 'sess-1',
      requestId: `${oldMs}-uuid`,
      atMs: oldMs,
    });
    store.keyboard_agent_action_at_ms = String(oldMs);

    expect(consumeKeyboardAgentAction()).toBeNull();
    expect(store.keyboard_agent_action).toBeUndefined();
    expect(store.keyboard_agent_action_at_ms).toBeUndefined();
  });

  it('drops and clears an action whose at-ms twin is missing', () => {
    store.keyboard_agent_action = JSON.stringify({
      type: 'regenerate',
      sessionId: 'sess-1',
      requestId: 'req-1',
      atMs: Date.now(),
    });

    expect(consumeKeyboardAgentAction()).toBeNull();
    expect(store.keyboard_agent_action).toBeUndefined();
  });

  it('drops and clears an invalid JSON action', () => {
    store.keyboard_agent_action = 'not-json{{{';
    store.keyboard_agent_action_at_ms = String(Date.now());

    expect(consumeKeyboardAgentAction()).toBeNull();
    expect(store.keyboard_agent_action).toBeUndefined();
    expect(store.keyboard_agent_action_at_ms).toBeUndefined();
  });

  it('returns null and clears for a malformed action missing sessionId/requestId', () => {
    const atMs = Date.now();
    store.keyboard_agent_action = JSON.stringify({ type: 'regenerate', atMs });
    store.keyboard_agent_action_at_ms = String(atMs);

    expect(consumeKeyboardAgentAction()).toBeNull();
    expect(store.keyboard_agent_action).toBeUndefined();
  });
});

// ─── isKeyboardAgentCancelled ──────────────────────────────────────────────────

describe('isKeyboardAgentCancelled', () => {
  it('returns false when the cancel flag is absent', () => {
    expect(isKeyboardAgentCancelled()).toBe(false);
  });

  it('returns true only when the cancel flag equals "1"', () => {
    store.keyboard_cancel_requested = '1';
    expect(isKeyboardAgentCancelled()).toBe(true);
  });

  it('returns false for any non-"1" value and does not clear the flag', () => {
    store.keyboard_cancel_requested = '0';
    expect(isKeyboardAgentCancelled()).toBe(false);
    expect(store.keyboard_cancel_requested).toBe('0');
  });
});

// ─── Example instructions ─────────────────────────────────────────────────────

// Onboarding's voice assistant step says what to dictate, so the keyboard hides its own examples.
describe('hideKeyboardAgentHints', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('hides them for 15 minutes, so a step the app never left stops on its own', () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    hideKeyboardAgentHints();
    expect(store.keyboard_agent_hints_hidden_until_ms).toBe(String(1_000_000 + 15 * 60_000));
  });

  it('renews the deadline when the app comes back to the foreground', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const show = hideKeyboardAgentHints();
    now.mockReturnValue(2_000_000);
    mockAppStateListener?.('background');
    expect(store.keyboard_agent_hints_hidden_until_ms).toBe(String(1_000_000 + 15 * 60_000));
    mockAppStateListener?.('active');
    expect(store.keyboard_agent_hints_hidden_until_ms).toBe(String(2_000_000 + 15 * 60_000));
    show();
  });

  it('shows them again when the step is left, and stops renewing', () => {
    const show = hideKeyboardAgentHints();
    expect(store.keyboard_agent_hints_hidden_until_ms).toBeDefined();
    show();
    expect(store.keyboard_agent_hints_hidden_until_ms).toBeUndefined();
    mockAppStateListener?.('active');
    expect(store.keyboard_agent_hints_hidden_until_ms).toBeUndefined();
  });
});

describe('snapshotKeyboardAgentRequest style rule resolution', () => {
  it('does not resurrect a stale config rule after the keyboard switches back to a built-in tone', () => {
    useConfigStore.setState({
      config: {
        defaultMode: 'cloud',
        dictationAgentEnabled: true,
        keyboardTone: 'default',
        keyboardStyleRules: [
          {
            id: 'rule-1',
            name: 'Slack',
            enabled: true,
            style: { mode: 'custom', instruction: 'Be super concise' },
            overrides: { language: 'es' },
          },
        ],
        activeKeyboardStyleRuleId: 'rule-1',
      } as any,
    });
    // Keyboard cleared the custom rule and switched to formal tone.
    delete store.keyboard_active_style_rule_id;
    store.keyboard_dictation_tone = 'formal';
    store.keyboard_agent_request = JSON.stringify({
      kind: 'compose',
      requestedAtMs: Date.now(),
    });

    const job = snapshotKeyboardAgentRequest('job-agent-1');
    expect(job?.kind).toBe('compose');
    expect(job?.tone).toBe('formal');
    expect(job?.customStyle).toBeUndefined();
    expect(job?.language).toBeUndefined();
  });

  it('captures customStyle and explicit auto language (null) from an active App Group style rule', () => {
    useConfigStore.setState({ config: null });
    store.keyboard_style_rules = JSON.stringify([
      {
        id: 'rule-auto',
        name: 'Auto Bullets',
        subtitle: 'Custom',
        mode: 'custom',
        customStyle: 'Reply in 3 bullets',
        language: 'auto',
      },
    ]);
    store.keyboard_active_style_rule_id = 'rule-auto';
    store.keyboard_dictation_tone = 'formal';
    store.keyboard_agent_request = JSON.stringify({
      kind: 'compose',
      requestedAtMs: Date.now(),
    });

    const job = snapshotKeyboardAgentRequest('job-agent-2');
    expect(job?.kind).toBe('compose');
    expect(job?.tone).toBe('default');
    expect(job?.customStyle).toBe('Reply in 3 bullets');
    expect(job?.language).toBeNull();
  });
});
