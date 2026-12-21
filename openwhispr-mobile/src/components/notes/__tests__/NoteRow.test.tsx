import React from 'react';
import { render, screen } from '@testing-library/react-native';
import type { Note } from '@/data';
import { NoteRow } from '@/components/notes/NoteRow';

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/SwipeableCard', () => ({
  SwipeableCard: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/notes/GroupedList', () => ({
  GroupedList: {
    Row: ({
      children,
      accessibilityLabel,
    }: {
      children: React.ReactNode;
      accessibilityLabel: string;
    }) =>
      require('react').createElement(
        require('react-native').View,
        { testID: 'row', accessibilityLabel },
        children,
      ),
  },
}));
jest.mock('@/hooks/useThemePalette', () => ({
  useThemePalette: () => ({ palette: { surfacePrimary: '#fff', surfaceSecondary: '#eee' } }),
}));
jest.mock('@/lib/formatNoteRowTime', () => ({ formatNoteRowTime: () => '9:41' }));

const note = (overrides: Partial<Note> = {}): Note =>
  ({
    id: 1,
    title: 'Planning',
    content: 'Body text',
    noteType: 'meeting',
    transcriptionStatus: 'done',
    conflictServerNote: null,
    pendingSync: 0,
    pushAttempts: 0,
    isPrivate: 0,
    summaryStatus: null,
    updatedAt: '2026-01-01 00:00:00',
    ...overrides,
  }) as Note;

const renderRow = (
  overrides: Partial<Note> = {},
  props: Partial<React.ComponentProps<typeof NoteRow>> = {},
) =>
  render(
    <NoteRow
      note={note(overrides)}
      bucket="today"
      onPress={jest.fn()}
      onDelete={jest.fn()}
      {...props}
    />,
  );

describe('NoteRow', () => {
  it('shows no badge on a settled note', () => {
    renderRow();
    expect(screen.queryByTestId(/^note-row-status-/)).toBeNull();
    expect(screen.getByTestId('row').props.accessibilityLabel).toBe('Planning, 9:41, Body text');
  });

  it.each([
    [{ transcriptionStatus: 'recording' }, {}, 'recording', 'Recording'],
    [{ transcriptionStatus: 'transcribing' }, {}, 'transcribing', 'Transcribing'],
    [{ transcriptionStatus: 'diarizing' }, {}, 'transcribing', 'Transcribing'],
    [
      { transcriptionStatus: 'failed' },
      { awaitingConnection: true },
      'waiting-for-connection',
      'Waiting for connection',
    ],
    [{ transcriptionStatus: 'failed' }, {}, 'failed', 'Transcript failed'],
    [{ conflictServerNote: '{}' }, {}, 'conflict', 'Edited elsewhere'],
    [{ pendingSync: 1, pushAttempts: 3 }, {}, 'not-synced', 'Not synced'],
    [{}, { pushRejected: true }, 'not-synced', 'Not synced'],
    [{ summaryStatus: 'running' }, {}, 'summarizing', 'Writing summary'],
  ] as const)('note %j with %j shows the %s badge', (overrides, props, status, label) => {
    renderRow(overrides, props);

    expect(screen.getByTestId(`note-row-status-${status}`)).toBeTruthy();
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.getByTestId('row').props.accessibilityLabel).toBe(
      `Planning, ${label}, 9:41, Body text`,
    );
  });

  it('does not call a private note not synced', () => {
    renderRow({ isPrivate: 1 }, { pushRejected: true });
    expect(screen.queryByTestId('note-row-status-not-synced')).toBeNull();
  });

  it('previews the first transcript line of a note with no text of its own', () => {
    renderRow({ content: '' }, { transcriptPreview: 'So, welcome everyone.' });
    expect(screen.getByText(/So, welcome everyone\./)).toBeTruthy();
    expect(screen.queryByText(/No additional text/)).toBeNull();
  });

  it('says there is no text when there is no transcript either', () => {
    renderRow({ content: '' });
    expect(screen.getByText(/No additional text/)).toBeTruthy();
  });
});
