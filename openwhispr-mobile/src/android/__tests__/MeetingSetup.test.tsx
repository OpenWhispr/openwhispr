import React from 'react';
import { render } from '@testing-library/react-native';
import { MeetingSetup } from '../MeetingSetup';

let mockOnDevice = true;
let mockKey: { providerId: string } | null = null;
let mockSignedIn = false;
const mockRequestSheet = jest.fn();
const mockRecordingView = jest.fn((_props: Record<string, unknown>) => null);
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ user: mockSignedIn ? { id: 'owner', isAnonymous: false } : null }),
}));
jest.mock('@/android/store/useAuthStore', () => jest.requireMock('@/store/useAuthStore'));
jest.mock('../meetingRouting', () => ({ meetingOnDevice: () => mockOnDevice }));
jest.mock('../providers/liveMeeting', () => ({ meetingKey: () => mockKey }));
jest.mock('@/lib/accountAccess', () => ({ requiresRealAccount: (user: unknown) => !user }));
jest.mock('@/android/lib/accountAccess', () => jest.requireMock('@/lib/accountAccess'));
jest.mock('../notes/RecordingView', () => ({
  RecordingView: (props: Record<string, unknown>) => mockRecordingView(props),
}));
jest.mock('../notes/strings', () => ({ notesT: (key: string) => key }));
jest.mock('../strings', () => ({ __esModule: true, default: { language: 'en' } }));
jest.mock('@/android/lib/notes/noteMeta', () => ({ formatNoteMetaDate: () => 'Today 10:00 AM' }));
jest.mock('@/android/store/useNotesStore', () => ({
  useNotesStore: (select: (state: unknown) => unknown) =>
    select({
      folders: [
        { id: 2, name: 'Meetings' },
        { id: 3, name: 'Clients' },
      ],
      getSpaceFolders: () => [{ id: 8, name: 'Design reviews' }],
    }),
}));
jest.mock('../notes/meetingSheetRequest', () => ({
  requestMeetingSheet: (...args: unknown[]) => mockRequestSheet(...args),
}));

beforeEach(() => {
  jest.useFakeTimers();
  mockOnDevice = true;
  mockKey = null;
  mockSignedIn = false;
  mockRequestSheet.mockClear();
  mockRecordingView.mockClear();
});
afterEach(() => jest.useRealTimers());

it('shows the recording view in Starting, never a setup page (Figma R5·2)', () => {
  render(<MeetingSetup onStart={jest.fn()} autoStart title="Weekly sync" />);
  expect(mockRecordingView.mock.calls.at(-1)![0]).toMatchObject({
    status: 'starting',
    title: 'Weekly sync',
  });
});

it('starts by itself after mount when opened from the Notes Start sheet', () => {
  const start = jest.fn();
  const view = render(<MeetingSetup onStart={start} autoStart />);
  expect(start).not.toHaveBeenCalled();
  jest.advanceTimersByTime(50);
  expect(start).toHaveBeenCalledTimes(1);
  view.rerender(<MeetingSetup onStart={start} autoStart />);
  jest.advanceTimersByTime(2000);
  expect(start).toHaveBeenCalledTimes(1);
  expect(mockRequestSheet).not.toHaveBeenCalled();
});

it('waits for the picked calendar event, but never longer than 1.5 s', () => {
  const start = jest.fn();
  render(<MeetingSetup onStart={start} autoStart ready={false} />);
  jest.advanceTimersByTime(1400);
  expect(start).not.toHaveBeenCalled();
  jest.advanceTimersByTime(100);
  expect(start).toHaveBeenCalledTimes(1);
});

it('opened without the Start sheet, goes back to Notes and opens it', () => {
  const start = jest.fn();
  render(<MeetingSetup onStart={start} />);
  jest.advanceTimersByTime(2000);
  expect(start).not.toHaveBeenCalled();
  expect(mockRequestSheet).toHaveBeenCalledTimes(1);
  expect(mockRequestSheet).toHaveBeenCalledWith(null, undefined);
});

it('sends a signed-out OpenWhispr Cloud meeting back to the sheet instead of a Sign in card', () => {
  mockOnDevice = false;
  const start = jest.fn();
  render(<MeetingSetup onStart={start} autoStart />);
  jest.advanceTimersByTime(2000);
  expect(start).not.toHaveBeenCalled();
  expect(mockRequestSheet).toHaveBeenCalledWith(null, undefined);
});

it.each([
  ['On device', true, null, false],
  ['a saved key', false, { providerId: 'deepgram' }, false],
  ['Cloud, signed in', false, null, true],
] as const)('starts at once with %s', (_name, onDevice, key, signedIn) => {
  mockOnDevice = onDevice;
  mockKey = key;
  mockSignedIn = signedIn;
  const start = jest.fn();
  render(<MeetingSetup onStart={start} autoStart />);
  jest.advanceTimersByTime(50);
  expect(start).toHaveBeenCalledTimes(1);
});

it.each([
  [undefined, 'Meetings'],
  [{ folderId: 3 }, 'Clients'],
  [{ folderId: 8, spaceId: 5 }, 'Design reviews'],
])('shows today and the folder the meeting goes in while it starts (%j)', (place, folder) => {
  render(<MeetingSetup onStart={jest.fn()} autoStart place={place} />);
  expect(mockRecordingView.mock.calls.at(-1)![0]).toMatchObject({
    chips: ['Today 10:00 AM', folder],
  });
});
