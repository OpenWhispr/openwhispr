import { act } from '@testing-library/react-native';
import { runMeetingWork, useMeetingWork } from '../meetingWork';
import { meetingStatusLine } from '../meetingStatusLine';
import type { Note } from '@/android/shared/data';

let mockStatus = 'transcribing';
let mockSegments: { text: string }[] = [];
let mockProgress: ((event: { done: number; total: number }) => void) | undefined;
const mockRemove = jest.fn();
jest.mock('@/android/shared/data', () => ({
  notesRepository: {
    getTranscriptionStatus: () => mockStatus,
    getSegments: () => mockSegments,
  },
}));
// The recording the phone decodes now; this note's unless a test says otherwise.
let mockSpeechJob: string | null = 'file://meeting-7.wav';
jest.mock('../../speechJob', () => ({ speechJobUri: () => mockSpeechJob }));
jest.mock('../../../../modules/android-dictation/src', () => ({
  dictationEvents: {
    addListener: (_name: string, listener: (event: { done: number; total: number }) => void) => {
      mockProgress = listener;
      return { remove: mockRemove };
    },
  },
}));
jest.mock('@/lib/transcriptAudio', () => ({
  isManagedMeetingAudioUri: (_id: number, uri: string | null) => !!uri,
}));

const t = ((key: string, options?: Record<string, unknown>) =>
  options ? `${key}:${JSON.stringify(options)}` : key) as never;

beforeEach(() => {
  jest.useFakeTimers();
  mockStatus = 'transcribing';
  mockSegments = [];
  mockSpeechJob = 'file://meeting-7.wav';
  mockProgress = undefined;
  mockRemove.mockClear();
  useMeetingWork.setState({ jobs: {} });
});
afterEach(() => jest.useRealTimers());

describe('runMeetingWork', () => {
  it('follows the note through its steps and the phone’s progress, then clears', async () => {
    let finish!: () => void;
    const done = runMeetingWork(7, () => new Promise<void>((resolve) => (finish = resolve)), {
      onPhone: true,
      audioUri: 'file://meeting-7.wav',
    });
    expect(useMeetingWork.getState().jobs[7]).toMatchObject({
      stage: 'transcribing',
      onPhone: true,
      retrying: false,
    });
    act(() => mockProgress?.({ done: 3, total: 8 }));
    expect(useMeetingWork.getState().jobs[7].part).toEqual({ done: 3, total: 8 });
    mockStatus = 'diarizing';
    act(() => jest.advanceTimersByTime(400));
    expect(useMeetingWork.getState().jobs[7].stage).toBe('speakers');
    mockStatus = 'done';
    act(() => jest.advanceTimersByTime(400));
    expect(useMeetingWork.getState().jobs[7].stage).toBe('summary');
    await act(async () => {
      finish();
      await done;
    });
    expect(useMeetingWork.getState().jobs[7]).toBeUndefined();
    expect(mockRemove).toHaveBeenCalled();
  });

  it('ignores progress from a one-window recording (dictation) and runs one job per note', async () => {
    let finish!: () => void;
    const work = jest.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const first = runMeetingWork(7, work, { onPhone: true, retrying: true });
    const second = runMeetingWork(7, work, { onPhone: true });
    expect(second).toBe(first);
    expect(work).toHaveBeenCalledTimes(1);
    act(() => mockProgress?.({ done: 1, total: 1 }));
    expect(useMeetingWork.getState().jobs[7].retrying).toBe(true);
    expect(useMeetingWork.getState().jobs[7].part).toBeUndefined();
    await act(async () => {
      finish();
      await first;
    });
  });

  it('takes no progress from a recording that isn’t this note’s', async () => {
    let finish!: () => void;
    const done = runMeetingWork(7, () => new Promise<void>((resolve) => (finish = resolve)), {
      onPhone: true,
      audioUri: 'file://meeting-7.wav',
    });
    mockSpeechJob = 'file://meeting-8.wav';
    act(() => mockProgress?.({ done: 3, total: 8 }));
    expect(useMeetingWork.getState().jobs[7].part).toBeUndefined();
    await act(async () => {
      finish();
      await done;
    });
  });

  it('keeps the same job while the poll finds nothing new, so nothing re-renders', async () => {
    let finish!: () => void;
    const done = runMeetingWork(7, () => new Promise<void>((resolve) => (finish = resolve)), {
      onPhone: true,
      audioUri: 'file://meeting-7.wav',
    });
    act(() => jest.advanceTimersByTime(400));
    const job = useMeetingWork.getState().jobs[7];
    act(() => jest.advanceTimersByTime(2000));
    expect(useMeetingWork.getState().jobs[7]).toBe(job);
    await act(async () => {
      finish();
      await done;
    });
  });

  it('passes the work’s error on and still clears the job', async () => {
    await expect(
      runMeetingWork(7, () => Promise.reject(new Error('crashed')), { onPhone: true }),
    ).rejects.toThrow('crashed');
    expect(useMeetingWork.getState().jobs[7]).toBeUndefined();
  });
});

describe('meetingStatusLine (Figma R3·4)', () => {
  const meeting = (status: string) =>
    ({
      id: 7,
      noteType: 'meeting',
      sourceFile: 'file://m.wav',
      transcriptionStatus: status,
    }) as Note;
  it('shows the step in the accent while it works, with the part', () => {
    expect(
      meetingStatusLine(
        meeting('transcribing'),
        {
          stage: 'transcribing',
          onPhone: true,
          retrying: false,
          speakerModel: false,
          summary: true,
          part: { done: 3, total: 8 },
        },
        t,
      ),
      // Three windows are done, so the phone is on the fourth.
    ).toEqual({ text: 'rowTranscribingOnPhone · partOf:{"done":4,"total":8}', accent: true });
  });
  it('reads Saved for later and Couldn’t transcribe in grey', () => {
    expect(meetingStatusLine(meeting('idle'), null, t)).toEqual({
      text: 'rowSavedForLater',
      accent: false,
    });
    expect(meetingStatusLine(meeting('failed'), null, t)).toEqual({
      text: 'rowCouldntTranscribe',
      accent: false,
    });
    expect(meetingStatusLine(meeting('done'), null, t)).toBeNull();
  });
  it('reads Transcript incomplete for a failed meeting that kept part of its transcript', () => {
    mockSegments = [{ text: 'The first half.' }];
    expect(meetingStatusLine(meeting('failed'), null, t)).toEqual({
      text: 'rowTranscriptIncomplete',
      accent: false,
    });
  });
});

it('shows the summary step only when a summary will be written', async () => {
  let finish!: () => void;
  const done = runMeetingWork(9, () => new Promise<void>((resolve) => (finish = resolve)), {
    onPhone: true,
    willSummarize: async () => false,
  });
  await act(async () => undefined);
  expect(useMeetingWork.getState().jobs[9].summary).toBe(false);
  mockStatus = 'done';
  act(() => jest.advanceTimersByTime(400));
  expect(
    meetingStatusLine(
      { id: 9, noteType: 'meeting', sourceFile: 'f', transcriptionStatus: 'done' } as Note,
      useMeetingWork.getState().jobs[9],
      t,
    ),
  ).toEqual({ text: 'rowFinishing', accent: true });
  await act(async () => {
    finish();
    await done;
  });
});
