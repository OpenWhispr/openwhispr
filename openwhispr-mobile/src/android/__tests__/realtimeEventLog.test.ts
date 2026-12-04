import { resetDebugLogForTests } from '@/android/lib/debugLog';
import { formatLine } from '@/android/lib/debugLogFormat';
import { logRealtimeEvent } from '@/android/transcription/realtimeEventLog';
import { AndroidDictation } from '../../../modules/android-dictation/src';

jest.mock('../../../modules/android-dictation/src', () => ({
  AndroidDictation: {
    isDebugLogging: jest.fn(() => true),
    debugLog: jest.fn(),
  },
}));

const loggedLines = (): string[] =>
  jest.mocked(AndroidDictation!.debugLog!).mock.calls.flatMap(([lines]) => lines);

beforeEach(() => {
  jest.clearAllMocks();
  resetDebugLogForTests(true);
});

afterEach(() => {
  resetDebugLogForTests(null);
});

describe('logRealtimeEvent', () => {
  it('does nothing when debug logging is off', () => {
    resetDebugLogForTests(false);
    logRealtimeEvent('m-off1', 1, {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_1',
      transcript: 'hello world',
    });
    expect(AndroidDictation?.debugLog).not.toHaveBeenCalled();
  });

  it('logs GA and legacy ws.settings cleanly without mislabeling null vs undefined', () => {
    logRealtimeEvent('m-set1', 1, {
      type: 'session.created',
      session: {
        audio: {
          input: {
            transcription: { model: 'gpt-4o-transcribe', language: 'de' },
            noise_reduction: { type: 'far_field' },
            turn_detection: {
              type: 'server_vad',
              threshold: 0.3,
              silence_duration_ms: 800,
              prefix_padding_ms: 500,
            },
          },
        },
      },
    });
    logRealtimeEvent('m-set1', 1, {
      type: 'session.updated',
      session: {
        audio: {
          input: {
            transcription: { model: 'gpt-4o-transcribe' },
            noise_reduction: null,
            turn_detection: {
              type: 'server_vad',
              threshold: 0.5,
              silence_duration_ms: 500,
              prefix_padding_ms: 500,
            },
          },
        },
      },
    });
    logRealtimeEvent('m-set1', 2, {
      type: 'transcription_session.created',
      session: {
        input_audio_transcription: null,
        input_audio_noise_reduction: null,
        turn_detection: null,
      },
    });
    logRealtimeEvent('m-set1', 2, {
      type: 'transcription_session.updated',
      session: {},
    });

    const lines = loggedLines();
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain(
      'ws.settings run=m-set1 n=1 event=session.created model=gpt-4o-transcribe lang=de noise=far_field vad=server_vad threshold=0.30 pause_ms=800 pad_ms=500',
    );
    expect(lines[1]).toContain(
      'ws.settings run=m-set1 n=1 event=session.updated model=gpt-4o-transcribe lang=auto noise=off vad=server_vad threshold=0.50 pause_ms=500 pad_ms=500',
    );
    expect(lines[2]).toContain(
      'ws.settings run=m-set1 n=2 event=transcription_session.created noise=off vad=off',
    );
    expect(lines[2]).not.toContain('lang=');
    expect(lines[2]).not.toContain('model=');
    expect(lines[3]).toContain('ws.settings run=m-set1 n=2 event=transcription_session.updated');
    expect(lines[3]).not.toContain('noise=');
    expect(lines[3]).not.toContain('vad=');
    expect(lines[3]).not.toContain('lang=');
  });

  it('logs ws.speech, ws.silence, and ws.line with counts/times only and zero redactions or text leaks', () => {
    const secret = 'Confidential biopsy results arrive Thursday';
    logRealtimeEvent('m-run1', 1, {
      type: 'input_audio_buffer.speech_started',
      item_id: 'item_42',
      audio_start_ms: 1200,
    });
    logRealtimeEvent('m-run1', 1, {
      type: 'input_audio_buffer.speech_stopped',
      item_id: 'item_42',
      audio_end_ms: 3450,
    });
    logRealtimeEvent('m-run1', 1, {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_42',
      transcript: secret,
    });

    const lines = loggedLines();
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('ws.speech run=m-run1 n=1 item=item_42 start_ms=1200');
    expect(lines[1]).toContain('ws.silence run=m-run1 n=1 item=item_42 end_ms=3450');
    expect(lines[2]).toContain('ws.line run=m-run1 n=1 item=item_42 words=5');

    const refusedLine = formatLine(new Date(), 'W', 'meet', 'ws.settings_refused', {
      run: 'm-run1',
      n: 1,
      code: 'invalid_value',
    });
    for (const line of [...lines, refusedLine]) {
      expect(line).not.toMatch(/<\d+ chars>/);
      expect(line).not.toContain('Confidential');
      expect(line).not.toContain('biopsy');
    }
  });

  it('handles non-string transcript values without throwing', () => {
    expect(() =>
      logRealtimeEvent('m-bad1', 1, {
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'item_null',
        transcript: null,
      }),
    ).not.toThrow();
    expect(() =>
      logRealtimeEvent('m-bad1', 1, {
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'item_num',
        transcript: 123,
      }),
    ).not.toThrow();
    const lines = loggedLines();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('item=item_null words=0');
    expect(lines[1]).toContain('item=item_num words=0');
  });

  it('skips synthetic liveAdapter partial_N clears while still logging real empty OpenAI items', () => {
    logRealtimeEvent('m-dg1', 1, {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'partial_1',
      transcript: '',
    });
    logRealtimeEvent('m-dg1', 1, {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_real_empty',
      transcript: '',
    });
    const lines = loggedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('ws.line run=m-dg1 n=1 item=item_real_empty words=0');
  });
});
