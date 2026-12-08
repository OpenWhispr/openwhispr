import type { Transcript } from '@/types';
import { formatDurationShort, transcriptMeta } from '../transcriptMeta';

const now = new Date(2026, 11, 3, 15).getTime();
const transcript = (fields: Partial<Transcript>): Transcript => ({
  id: '1',
  text: 'Hello',
  createdAt: now,
  updatedAt: now,
  provider: 'cloud',
  ...fields,
});

it('shows only the time for keyboard dictations and includes source for recordings', () => {
  expect(transcriptMeta(transcript({ requestContext: 'keyboard' }), now)).toBe('Just now');
  expect(
    transcriptMeta(transcript({ createdAt: now - 2 * 60_000, requestContext: 'keyboard' }), now),
  ).toBe('2 min ago');
  expect(
    transcriptMeta(transcript({ createdAt: now - 2 * 60_000, requestContext: 'recording' }), now),
  ).toBe('2 min ago · Recording');
});

it('adds the length of an uploaded file', () => {
  const meta = transcriptMeta(
    transcript({ createdAt: now - 3 * 3_600_000, requestContext: 'file', duration: 185 }),
    now,
  );
  expect(meta).toMatch(/ · Upload · 3 min$/);
});

it('leaves out a source it was never told', () => {
  expect(transcriptMeta(transcript({}), now)).toBe('Just now');
});

it.each([
  [0.4, '1 sec'],
  [45, '45 sec'],
  [185, '3 min'],
  [3600, '1 hr'],
  [3900, '1 hr 5 min'],
])('formats %s seconds as %s', (seconds, label) => {
  expect(formatDurationShort(seconds)).toBe(label);
});
