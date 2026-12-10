import { Buffer } from 'buffer';
import {
  createMeetingHallucinationGuard,
  evaluateMeetingTranscript,
  inspectRepetitionLoop,
} from '../meetingHallucinationFilter';
import { findQuietestOffsetMs } from '../wavRange';
import {
  LegCaptureTimeline,
  applyLegTimeline,
} from '../../../services/transcription/realtimeReconnect';

describe('meetingHallucinationFilter (mobile)', () => {
  it('drops hallucinations over confirmed silent audio while keeping audible speech', () => {
    const guard = createMeetingHallucinationGuard({ language: 'en' });
    for (let t = 0; t < 2000; t += 100) {
      guard.recordAudioActivity(t, t + 100, 0.0005, 0.002);
    }
    expect(guard.evaluateFinal('Thank you.', { startMs: 400, endMs: 1400 }).action).toBe('drop');

    for (let t = 5000; t < 7000; t += 100) {
      guard.recordAudioActivity(t, t + 100, 0.05, 0.2);
    }
    expect(
      guard.evaluateFinal('Let us finalize the budget.', { startMs: 5200, endMs: 6800 }),
    ).toEqual({
      action: 'keep',
      text: 'Let us finalize the budget.',
      reason: null,
    });
  });

  it('filters boilerplate, annotations, low logprobs, and trims trailing repetition loops', () => {
    expect(evaluateMeetingTranscript('[Music]').action).toBe('drop');
    expect(evaluateMeetingTranscript('♪ la la ♪').action).toBe('drop');
    expect(evaluateMeetingTranscript(`[Music]${'\t'.repeat(10_000)}real words`).action).toBe(
      'keep',
    );
    expect(evaluateMeetingTranscript('Thanks for watching!').action).toBe('drop');
    expect(evaluateMeetingTranscript('Noise word', { avgLogprob: -1.6 }).action).toBe('drop');
    expect(
      inspectRepetitionLoop('We should ship on Monday I think I think I think I think'),
    ).toEqual({
      action: 'trim',
      text: 'We should ship on Monday',
    });
  });

  it('infers active scripts in auto mode and drops short wrong-script blips', () => {
    const guard = createMeetingHallucinationGuard({ language: 'auto' });
    const turns = [
      'Good morning everyone, thanks for joining the sprint planning call.',
      'First let us review the completed milestones from last week.',
      'The mobile diarization pipeline now preserves phrase level timings cleanly.',
      'We also updated the real time stream to prune older conversation items.',
      'Please drop any remaining blockers into the shared document before noon.',
    ];
    for (const turn of turns) {
      expect(guard.evaluateFinal(turn).action).toBe('keep');
    }
    expect(guard.evaluateFinal('Да.').action).toBe('drop');
    expect(guard.evaluateFinal('Yes.').action).toBe('keep');
  });
});

describe('LegCaptureTimeline and findQuietestOffsetMs', () => {
  it('maps leg audio offsets onto capture clock with zero drift across suppressed silence', () => {
    const timeline = new LegCaptureTimeline(1000);
    // 0..3000 ms sent continuously from capture 1000..4000 ms.
    expect(timeline.toCaptureMs(2000)).toBe(3000);
    // 10 s of silence suppressed; audio resumes at capture 14000 ms (leg audio 3000 ms).
    timeline.record(3000, 14000);
    const rewritten = applyLegTimeline(
      { type: 'input_audio_buffer.speech_started', audio_start_ms: 3500, audio_end_ms: 5200 },
      timeline,
    );
    expect(rewritten.audio_start_ms).toBe(14500);
    expect(rewritten.audio_end_ms).toBe(16200);
    // Earlier timestamps still map via the earlier anchor.
    expect(timeline.toCaptureMs(1500)).toBe(2500);
  });

  it('locates the quietest 200 ms valley inside a 16 kHz mono PCM buffer', () => {
    const samplesPerFrame = 3200; // 200 ms at 16 kHz
    const totalFrames = 5;
    const pcm = Buffer.alloc(samplesPerFrame * totalFrames * 2);
    for (let f = 0; f < totalFrames; f++) {
      const amp = f === 3 ? 10 : 8000; // frame 3 (600..800 ms) is the quiet valley
      for (let s = 0; s < samplesPerFrame; s++) {
        pcm.writeInt16LE(amp, (f * samplesPerFrame + s) * 2);
      }
    }
    expect(findQuietestOffsetMs(pcm)).toBe(700);
  });
});
