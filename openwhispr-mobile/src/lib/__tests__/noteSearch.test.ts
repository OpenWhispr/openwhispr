import type { Note } from '@/data';
import {
  filterSearchResults,
  groupSearchResults,
  highlightParts,
  searchExcerpt,
  searchMatch,
} from '../noteSearch';

const note = (id: number, updatedAt: string, noteType = 'personal'): Note =>
  ({ id, title: `Note ${id}`, content: '', noteType, updatedAt }) as Note;

it('narrows results to meetings or to everything else', () => {
  const results = [note(1, '', 'meeting'), note(2, '', 'personal'), note(3, '', 'upload')];
  expect(filterSearchResults(results, 'meetings').map((n) => n.id)).toEqual([1]);
  expect(filterSearchResults(results, 'notes').map((n) => n.id)).toEqual([2, 3]);
  expect(filterSearchResults(results, 'all')).toHaveLength(3);
});

it('groups results into Today, This week and Earlier, newest first', () => {
  const now = new Date(2026, 11, 3, 15);
  const iso = (d: number, h = 12) => new Date(2026, 11, d, h).toISOString();
  const groups = groupSearchResults(
    [
      note(1, iso(3, 9)),
      note(2, iso(1)),
      note(3, new Date(2026, 10, 28).toISOString()),
      note(4, iso(3, 14)),
    ].concat(note(5, new Date(2026, 10, 20).toISOString())),
    now,
  );
  expect(groups.map((g) => [g.key, g.notes.map((n) => n.id)])).toEqual([
    ['today', [4, 1]],
    ['week', [2, 3]],
    ['earlier', [5]],
  ]);
});

it('cuts an excerpt around the match without Markdown marks', () => {
  const content =
    '## Agenda\n\nWe talked through hiring and budgets for a while, then agreed to **move the roadmap** deadline to February so design has time.';
  const excerpt = searchExcerpt(content, 'roadmap');
  expect(excerpt.startsWith('…')).toBe(true);
  expect(excerpt).toContain('move the roadmap deadline');
  expect(excerpt).not.toContain('**');
});

it('starts the excerpt at the beginning when the match is only in the title', () => {
  expect(searchExcerpt('Short body', 'title words')).toBe('Short body');
});

it('marks every match whatever its case', () => {
  expect(highlightParts('Roadmap and roadmap', 'ROADMAP')).toEqual([
    { text: 'Roadmap', match: true },
    { text: ' and ', match: false },
    { text: 'roadmap', match: true },
  ]);
  expect(highlightParts('Nothing here', '')).toEqual([{ text: 'Nothing here', match: false }]);
});

describe('searchMatch', () => {
  const meeting = (fields: Partial<Note>): Note =>
    ({ id: 1, title: 'Sync', content: '', enhancedContent: null, ...fields }) as Note;
  const transcript =
    'to the offsite.\nThen Priya raised the Zanzibar contract and nobody objected.';

  it('takes the excerpt from the note’s own text first, then its summary, then its transcript', () => {
    const all = meeting({ content: 'Zanzibar notes', enhancedContent: 'Zanzibar summary' });
    expect(searchMatch(all, transcript, 'zanzibar')).toEqual({
      source: 'notes',
      excerpt: 'Zanzibar notes',
    });
    expect(
      searchMatch(meeting({ enhancedContent: 'Zanzibar summary' }), transcript, 'zanzibar'),
    ).toEqual({ source: 'enhanced', excerpt: 'Zanzibar summary' });
    const fromTranscript = searchMatch(
      meeting({ content: 'Other things' }),
      transcript,
      'Zanzibar ',
    );
    expect(fromTranscript.source).toBe('transcript');
    expect(fromTranscript.excerpt).toContain('Then Priya raised the Zanzibar contract');
    expect(fromTranscript.excerpt).not.toContain('\n');
  });

  it('has no source for a match in the title alone, and shows the start of the note', () => {
    expect(searchMatch(meeting({ content: 'Short body' }), null, 'sync')).toEqual({
      source: null,
      excerpt: 'Short body',
    });
  });
});
