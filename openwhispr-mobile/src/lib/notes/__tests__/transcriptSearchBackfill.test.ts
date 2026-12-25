const mockIndexTranscriptsForSearch = jest.fn();
const mockIsMeetingActive = jest.fn();
const mockCaptureException = jest.fn();
jest.mock('@/data', () => ({
  notesRepository: {
    indexTranscriptsForSearch: (limit: number) => mockIndexTranscriptsForSearch(limit),
  },
}));
jest.mock('@/lib/notes/activeMeeting', () => ({ isMeetingActive: () => mockIsMeetingActive() }));
jest.mock('@/lib/sentry', () => ({
  Sentry: { captureException: (...args: unknown[]) => mockCaptureException(...args) },
}));

import {
  runTranscriptSearchBackfill,
  startTranscriptSearchBackfillOnce,
} from '../transcriptSearchBackfill';

const BATCH = 10;

function deps(batches: (number | Error)[]) {
  const indexBatch = jest.fn((_limit: number): number => {
    const next = batches.shift() ?? 0;
    if (next instanceof Error) throw next;
    return next;
  });
  return { indexBatch, isMeetingActive: jest.fn(() => false), reportError: jest.fn() };
}

beforeEach(() => {
  jest.useFakeTimers();
  mockIndexTranscriptsForSearch.mockReset().mockReturnValue(0);
  mockIsMeetingActive.mockReset().mockReturnValue(false);
  mockCaptureException.mockReset();
});

afterEach(() => {
  jest.useRealTimers();
});

it('does nothing in the call that starts it', () => {
  const d = deps([BATCH]);
  runTranscriptSearchBackfill(d);
  expect(d.indexBatch).not.toHaveBeenCalled();
});

it('runs one batch per tick until a batch comes back short', () => {
  const d = deps([BATCH, BATCH, 3]);
  runTranscriptSearchBackfill(d);

  jest.advanceTimersToNextTimer();
  expect(d.indexBatch).toHaveBeenCalledTimes(1);
  expect(d.indexBatch).toHaveBeenLastCalledWith(BATCH);
  jest.advanceTimersToNextTimer();
  expect(d.indexBatch).toHaveBeenCalledTimes(2);
  jest.runAllTimers();
  expect(d.indexBatch).toHaveBeenCalledTimes(3);
  expect(jest.getTimerCount()).toBe(0);
});

it('waits out a meeting, then carries on', () => {
  const d = deps([BATCH, 0]);
  d.isMeetingActive.mockReturnValue(true);
  runTranscriptSearchBackfill(d);

  jest.advanceTimersByTime(60_000);
  expect(d.indexBatch).not.toHaveBeenCalled();

  d.isMeetingActive.mockReturnValue(false);
  jest.advanceTimersToNextTimer();
  expect(d.indexBatch).toHaveBeenCalledTimes(1);

  // A meeting that starts between two batches holds the next one back too.
  d.isMeetingActive.mockReturnValue(true);
  jest.advanceTimersByTime(60_000);
  expect(d.indexBatch).toHaveBeenCalledTimes(1);
  d.isMeetingActive.mockReturnValue(false);
  jest.runAllTimers();
  expect(d.indexBatch).toHaveBeenCalledTimes(2);
});

it('reports a failed batch and stops until the next launch', () => {
  const failure = new Error('disk full');
  const d = deps([BATCH, failure, BATCH]);
  runTranscriptSearchBackfill(d);

  jest.runAllTimers();
  expect(d.indexBatch).toHaveBeenCalledTimes(2);
  expect(d.reportError).toHaveBeenCalledWith(failure);
  expect(jest.getTimerCount()).toBe(0);
});

it('starts a single pass however often it is asked to', () => {
  mockIndexTranscriptsForSearch.mockReturnValueOnce(BATCH).mockReturnValue(0);
  startTranscriptSearchBackfillOnce();
  startTranscriptSearchBackfillOnce();
  expect(jest.getTimerCount()).toBe(1);

  jest.runAllTimers();
  expect(mockIndexTranscriptsForSearch).toHaveBeenCalledTimes(2);
  startTranscriptSearchBackfillOnce();
  expect(jest.getTimerCount()).toBe(0);
});
