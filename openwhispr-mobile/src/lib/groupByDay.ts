export type DayGroup<T> = {
  /** `today`, `yesterday`, or the day as `YYYY-MM-DD`. */
  key: string;
  label: string;
  items: T[];
};

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function localDateKey(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function dayLabel(date: Date, now: Date): string {
  return date.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
}

/**
 * Groups items by the calendar day they happened on, newest day first and newest item first
 * within a day: Today, Yesterday, then each earlier day by its date. Days with nothing in them
 * are left out, and an item from the future counts as today.
 */
export function groupByDay<T>(
  items: readonly T[],
  getTime: (item: T) => number,
  now: Date = new Date(),
): DayGroup<T>[] {
  const today = startOfDay(now);
  const yesterday = startOfDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  const groups = new Map<string, DayGroup<T>>();

  const sorted = [...items].sort((a, b) => getTime(b) - getTime(a));
  for (const item of sorted) {
    const date = new Date(getTime(item));
    const start = startOfDay(date);
    let key: string;
    let label: string;
    if (start >= today) {
      key = 'today';
      label = 'Today';
    } else if (start === yesterday) {
      key = 'yesterday';
      label = 'Yesterday';
    } else {
      key = localDateKey(date);
      label = dayLabel(date, now);
    }
    let group = groups.get(key);
    if (!group) {
      group = { key, label, items: [] };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  return [...groups.values()];
}
