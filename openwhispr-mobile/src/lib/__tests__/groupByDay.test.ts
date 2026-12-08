import { groupByDay } from '../groupByDay';

const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime();
const now = new Date(2026, 11, 3, 15);

it('puts items under Today, Yesterday, then each earlier day, newest first', () => {
  const items = [
    { id: 'old', t: at(2026, 11, 28) },
    { id: 'today-early', t: at(2026, 12, 3, 8) },
    { id: 'yesterday', t: at(2026, 12, 2, 23) },
    { id: 'today-late', t: at(2026, 12, 3, 14) },
  ];
  const groups = groupByDay(items, (i) => i.t, now);
  expect(groups.map((g) => g.key)).toEqual(['today', 'yesterday', '2026-11-28']);
  expect(groups[0].label).toBe('Today');
  expect(groups[1].label).toBe('Yesterday');
  expect(groups[0].items.map((i) => i.id)).toEqual(['today-late', 'today-early']);
});

it('counts an item from the future as today and leaves empty days out', () => {
  const groups = groupByDay([{ t: at(2026, 12, 4) }], (i) => i.t, now);
  expect(groups).toHaveLength(1);
  expect(groups[0].key).toBe('today');
});

it('names the year only for another year', () => {
  const [thisYear, lastYear] = groupByDay(
    [{ t: at(2026, 1, 5) }, { t: at(2025, 12, 30) }],
    (i) => i.t,
    now,
  );
  expect(thisYear.label).not.toMatch(/2026/);
  expect(lastYear.label).toMatch(/2025/);
});
