import { fireEvent, render } from '@testing-library/react-native';
import { ComingUpSection } from '../ComingUpSection';
import type { TodaysMeeting } from '@/hooks/useTodaysMeetings';
import type { GoogleCalendarEvent } from '@/data/calendarTypes';

jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));

const NOW = new Date(2026, 11, 3, 9, 48);

const meeting = (id: number, noteId: number | null = null): TodaysMeeting => ({
  event: {
    id,
    accountId: 1,
    googleCalendarId: 'primary',
    googleEventId: `event-${id}`,
    summary: `Meeting ${id}`,
    startAt: new Date(2026, 11, 3, 10, 0).toISOString(),
    endAt: new Date(2026, 11, 3, 10, 30).toISOString(),
    allDay: 0,
    status: 'confirmed',
    attendeesJson: JSON.stringify([{ email: 'sam@acme.com', displayName: 'Sam Rivera' }]),
  } as GoogleCalendarEvent,
  account: undefined,
  noteId,
});

describe('ComingUpSection', () => {
  it('shows the next meeting and opens it', () => {
    const onOpenMeeting = jest.fn();
    const next = meeting(1);
    const screen = render(
      <ComingUpSection
        meetings={[next]}
        now={NOW}
        onOpenMeeting={onOpenMeeting}
        onShowMore={jest.fn()}
      />,
    );

    expect(screen.getByText('Meeting 1')).toBeTruthy();
    expect(screen.getByText('In 12 min')).toBeTruthy();
    expect(screen.queryByTestId('coming-up-show-more')).toBeNull();
    expect(screen.getByTestId('coming-up-card').props.accessibilityHint).toBe(
      'Starts a note for it',
    );
    fireEvent.press(screen.getByTestId('coming-up-card'));
    expect(onOpenMeeting).toHaveBeenCalledWith(next);
  });

  it('opens the note a meeting already has and offers the rest of the day', () => {
    const onShowMore = jest.fn();
    const screen = render(
      <ComingUpSection
        meetings={[meeting(1, 42), meeting(2)]}
        now={NOW}
        onOpenMeeting={jest.fn()}
        onShowMore={onShowMore}
      />,
    );

    expect(screen.getByTestId('coming-up-card').props.accessibilityHint).toBe('Opens its note');
    fireEvent.press(screen.getByTestId('coming-up-show-more'));
    expect(onShowMore).toHaveBeenCalled();
  });

  it('suggests a break once the day’s meetings are over', () => {
    const screen = render(
      <ComingUpSection meetings={[]} now={NOW} onOpenMeeting={jest.fn()} onShowMore={jest.fn()} />,
    );
    expect(screen.getByTestId('coming-up-break')).toBeTruthy();
    expect(screen.getByText('Time for a break')).toBeTruthy();
  });
});
