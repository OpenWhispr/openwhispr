const mockNativeDiarize = jest.fn();

jest.mock('../../../../modules/speaker-diarization/src', () => ({
  SpeakerDiarization: {
    isAvailable: () => true,
    isModelDownloaded: async () => true,
    downloadModel: async () => undefined,
    deleteModel: async () => undefined,
    diarize: (...args: unknown[]) => mockNativeDiarize(...args),
  },
}));

import { FluidAudioDiarizer } from '../fluidAudioDiarizer';

describe('FluidAudioDiarizer', () => {
  beforeEach(() => {
    mockNativeDiarize.mockReset();
  });

  it('always auto-clusters natively (passes 0) and preserves fewer natural speakers than the calendar count', async () => {
    mockNativeDiarize.mockResolvedValue({
      segments: [
        { startTime: 0, endTime: 4, speakerId: 'Speaker 1', embedding: [3, 0] },
        { startTime: 5, endTime: 9, speakerId: 'Speaker 2', embedding: [0, 4] },
      ],
    });

    const result = await FluidAudioDiarizer.diarize('file:///meeting.wav', 6);

    expect(mockNativeDiarize).toHaveBeenCalledWith('file:///meeting.wav', 0);
    expect(result.speakerCount).toBe(2);
    expect(result.embeddings[0]).toEqual([1, 0]);
    expect(result.embeddings[1]).toEqual([0, 1]);
  });

  it('merges surplus clusters down to the cap by cosine similarity and renumbers densely', async () => {
    mockNativeDiarize.mockResolvedValue({
      segments: [
        { startTime: 0, endTime: 10, speakerId: 'A', embedding: [1, 0] },
        { startTime: 10, endTime: 18, speakerId: 'B', embedding: [0, 1] },
        // Short fragment of speaker B that auto-clustering split off:
        { startTime: 18, endTime: 19.5, speakerId: 'B_frag', embedding: [0.1, 0.99] },
      ],
    });

    const result = await FluidAudioDiarizer.diarize('file:///meeting.wav', 2);

    expect(result.speakerCount).toBe(2);
    expect(result.segments.map((s) => s.speakerId)).toEqual([0, 1, 1]);
    expect(Object.keys(result.embeddings).map(Number).sort()).toEqual([0, 1]);
  });
});
