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

  it('trims a leading phrase loop when substantial non-loop speech follows', () => {
    expect(
      inspectRepetitionLoop(
        'thank you thank you thank you thank you we should review the quarterly roadmap today okay',
      ),
    ).toEqual({
      action: 'trim',
      text: 'we should review the quarterly roadmap today okay',
    });
  });

  it('keeps a short repeated word inside a longer utterance', () => {
    for (const text of [
      'and then I told him no no no no no',
      'no no no no no that is not what we agreed on',
      'I looked at it and no no no no no no no no it was wrong',
      'um um um um um we should review the quarterly roadmap today',
    ]) {
      expect(inspectRepetitionLoop(text)).toEqual({ action: 'keep', text });
      expect(evaluateMeetingTranscript(text)).toEqual({ action: 'keep', text, reason: null });
    }
  });

  it('never drops the words around a repeat that takes most of a segment', () => {
    expect(inspectRepetitionLoop('the the the the the hello')).toEqual({
      action: 'trim',
      text: 'the hello',
    });
    expect(inspectRepetitionLoop('I said no no no no no')).toEqual({
      action: 'trim',
      text: 'I said no',
    });
    expect(
      inspectRepetitionLoop(
        'Okay thank you so much thank you so much thank you so much thank you so much',
      ),
    ).toEqual({ action: 'trim', text: 'Okay thank you so much' });
  });

  it('drops a segment that is nothing but a repeat, unless audio at speaking level backs it', () => {
    const loud = { observedMs: 2500, activeMs: 1500, maxRms: 0.05 };
    const faint = { observedMs: 2500, activeMs: 300, maxRms: 0.004 };

    expect(evaluateMeetingTranscript('no no no no no')).toEqual({
      action: 'drop',
      text: '',
      reason: 'repetition_loop',
    });
    expect(evaluateMeetingTranscript('No, no, no, no, no.', { audioTelemetry: faint }).action).toBe(
      'drop',
    );
    expect(evaluateMeetingTranscript('No, no, no, no, no.', { audioTelemetry: loud })).toEqual({
      action: 'keep',
      text: 'No, no, no, no, no.',
      reason: null,
    });
    expect(
      evaluateMeetingTranscript('thank you thank you thank you thank you', {
        audioTelemetry: faint,
      }).action,
    ).toBe('drop');
  });

  it('matches normalized Russian boilerplate despite NFKD stripping U+0306 from й', () => {
    expect(evaluateMeetingTranscript('Подписывайтесь на канал!')).toEqual({
      action: 'drop',
      text: '',
      reason: 'known_boilerplate',
    });
  });

  it('preserves combining marks in Indic scripts during normalization and loop inspection', () => {
    expect(inspectRepetitionLoop('नमस्ते नमस्ते नमस्ते नमस्ते नमस्ते')).toEqual({
      action: 'drop',
      text: '',
    });
    expect(evaluateMeetingTranscript('नमस्ते दुनिया', { avgLogprob: -1.2 }).action).toBe('keep');
  });

  it('counts unspaced CJK/Thai words accurately and infers CJK script families while keeping Latin', () => {
    // Long Japanese turn must not be treated as <=4 words on moderate low logprob (-1.5).
    expect(
      evaluateMeetingTranscript('明日の会議で新しい機能について話し合いましょう', {
        languages: ['ja'],
        avgLogprob: -1.5,
      }).action,
    ).toBe('keep');

    // Mostly Hiragana/Katakana auto-mode meeting infers Han family too and always allows Latin.
    const guard = createMeetingHallucinationGuard({ language: 'auto' });
    const jaTurns = [
      'あしたのかいぎであたらしいきのうについてはなしあいましょう',
      'まずせんしゅうのかんりょうしたたすくをかくにんします',
      'つぎにもばいるのたいみんぐしゅうせいについてきょうゆうします',
      'もんだいがあればごごまでにどきゅめんとにきさいしてください',
      'ではつぎのすぷりんとのけいかくにすすみましょう',
    ];
    for (const turn of jaTurns) {
      expect(guard.evaluateFinal(turn).action).toBe('keep');
    }
    // Short Kanji (Han) and Latin stay kept; Cyrillic blip is dropped.
    expect(guard.evaluateFinal('了解。').action).toBe('keep');
    expect(guard.evaluateFinal('OK.').action).toBe('keep');
    expect(guard.evaluateFinal('Да.').action).toBe('drop');
  });

  it('groups Hangul with Han and aborts script inference when unmatched scripts are significant', () => {
    const koGuard = createMeetingHallucinationGuard({ language: 'auto' });
    const koTurns = [
      '안녕하세요 오늘 스프린트 계획 회의를 시작하도록 하겠습니다',
      '지난 주에 완료한 모바일 음성 인식 작업을 먼저 확인해 보겠습니다',
      '이번 주에는 화자 분리 정확도와 지연 시간을 개선할 예정입니다',
      '추가로 발견된 이슈가 있으면 공유 문서에 바로 기록해 주세요',
      '마지막으로 다음 배포 일정과 테스트 범위를 정리하겠습니다',
    ];
    for (const turn of koTurns) {
      expect(koGuard.evaluateFinal(turn).action).toBe('keep');
    }
    expect(koGuard.evaluateFinal('確認。').action).toBe('keep');
    expect(koGuard.evaluateFinal('OK.').action).toBe('keep');
    expect(koGuard.evaluateFinal('Да.').action).toBe('drop');

    // Unlisted script (Cherokee) aborts inferred script filtering so short fragments are never dropped.
    const unlistedGuard = createMeetingHallucinationGuard({ language: 'auto' });
    const cherokeeTurns = [
      'ᎣᏏᏲ ᏂᎦᏓ ᎪᎯ ᎢᎦ ᏗᎦᎸᏫᏍᏓᏁᏗ ᏕᏘᏲᎭ ᎠᏂ ᎤᎾᏓᏟᏌᎲ',
      'ᎢᎬᏱ ᏕᏘᎪᎵᏯ ᎤᎶᏐᏅ ᏑᎾᏙᏓᏆᏍᏗ ᏚᏂᎸᏫᏍᏓᏁᎸ ᏂᎦᏓ',
      'ᏔᎵᏁ ᏕᏘᏬᏂᏏ ᎢᏤ ᏗᎦᎸᏫᏍᏓᏁᏗ ᎠᎴ ᏗᎦᏘᏯ ᎤᏠᏯᏍᏗ',
      'ᎢᏳᏃ ᎪᎱᏍᏗ ᎤᏕᏲᏗ ᏱᎩ ᎪᏪᎵ ᎤᏠᏯᏍᏗ ᎰᏪᎳᎦ ᎪᎯ ᎢᎦ',
      'ᎤᎵᏍᏆᎸᏗ ᏕᏘᏑᏰᏏ ᏐᎢ ᏑᎾᏙᏓᏆᏍᏗ ᏗᎦᎸᏫᏍᏓᏁᏗ ᏂᎦᏓ',
    ];
    for (const turn of cherokeeTurns) {
      expect(unlistedGuard.evaluateFinal(turn).action).toBe('keep');
    }
    expect(unlistedGuard.evaluateFinal('ᎣᏏᏲ').action).toBe('keep');
  });

  it('does not drop pure numbers in non-Latin meetings under Rule 7', () => {
    expect(
      evaluateMeetingTranscript('2026', {
        languages: ['ja'],
        avgLogprob: -1.1,
      }).action,
    ).toBe('keep');
    expect(
      evaluateMeetingTranscript('foo', {
        languages: ['ja'],
        avgLogprob: -1.1,
      }),
    ).toEqual({
      action: 'drop',
      text: '',
      reason: 'non_latin_low_evidence_latin',
    });
  });

  it('caps boilerplate prefix drops to short turns (<=8 words) or low evidence', () => {
    expect(evaluateMeetingTranscript('Subtitles by Jane Doe').action).toBe('drop');
    const longSentence =
      'Transcribed by the meeting team and we agreed to ship the release on Tuesday morning';
    expect(evaluateMeetingTranscript(longSentence).action).toBe('keep');
    expect(evaluateMeetingTranscript(longSentence, { avgLogprob: -1.2 }).action).toBe('drop');
  });

  it('does not split Katakana words on prolonged sound mark ー (R4-L5)', () => {
    // 7-char Katakana word with ー counts as 4 words (<= 4), so low logprob drops it as a fragment.
    expect(
      evaluateMeetingTranscript('サーバーエラー', {
        languages: ['ja'],
        avgLogprob: -1.5,
      }),
    ).toEqual({
      action: 'drop',
      text: '',
      reason: 'low_logprob_fragment',
    });
    // Longer Katakana/Japanese sentence with ー counts as > 4 words and stays kept at -1.5.
    expect(
      evaluateMeetingTranscript('サーバーエラーが発生しました', {
        languages: ['ja'],
        avgLogprob: -1.5,
      }).action,
    ).toBe('keep');
  });

  it('preserves multi-word dictionary terms containing single-letter tokens under Rule 7 (R1-L2)', () => {
    expect(
      evaluateMeetingTranscript('Model X', {
        languages: ['ja'],
        avgLogprob: -1.1,
        dictionaryTerms: ['Model X'],
      }).action,
    ).toBe('keep');
    // Standalone single-letter token must still be dropped unless explicitly whitelisted.
    expect(
      evaluateMeetingTranscript('X', {
        languages: ['ja'],
        avgLogprob: -1.1,
        dictionaryTerms: ['Model X'],
      }),
    ).toEqual({
      action: 'drop',
      text: '',
      reason: 'non_latin_low_evidence_latin',
    });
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
