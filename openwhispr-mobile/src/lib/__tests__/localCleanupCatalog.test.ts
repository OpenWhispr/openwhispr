import {
  capDictionaryForLocalGguf,
  getLocalCleanupCatalog,
  MAX_GGUF_DICTIONARY_CHARS,
  MAX_GGUF_PERSONAL_WORDS,
  MAX_GGUF_SHARED_WORDS,
  recommendedCleanupModelKey,
  selectLocalCleanupEngine,
  type LocalCleanupAvailability,
} from '../localCleanupCatalog';

const GIB = 1024 * 1024 * 1024;

const makeAvailability = (
  overrides: Partial<LocalCleanupAvailability> = {},
): LocalCleanupAvailability => ({
  llamaSupported: true,
  downloaded: {
    'openwhispr-text-edit-0.8b-v1-q8_0': false,
    'openwhispr-text-edit-2b-v1-q4_k_m': false,
    'openwhispr-text-edit-4b-v1-q4_k_m': false,
  },
  appleFmReady: true,
  totalMemoryBytes: 8 * GIB,
  ...overrides,
});

describe('recommendedCleanupModelKey', () => {
  it('recommends OpenWhispr Text Edit 2B on 8 GB+ devices', () => {
    expect(recommendedCleanupModelKey(8 * GIB)).toBe('openwhispr-text-edit-2b-v1-q4_k_m');
    expect(recommendedCleanupModelKey(12 * GIB)).toBe('openwhispr-text-edit-2b-v1-q4_k_m');
  });

  it('recommends OpenWhispr Text Edit 0.8B on < 8 GB devices and when RAM is unknown', () => {
    expect(recommendedCleanupModelKey(6 * GIB)).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(recommendedCleanupModelKey(4 * GIB)).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(recommendedCleanupModelKey(null)).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(recommendedCleanupModelKey(undefined)).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
  });
});

describe('selectLocalCleanupEngine', () => {
  it('prefers downloaded OpenWhispr Text Edit over Apple Intelligence in Automatic mode', () => {
    const choice = selectLocalCleanupEngine(
      makeAvailability({
        downloaded: {
          'openwhispr-text-edit-0.8b-v1-q8_0': false,
          'openwhispr-text-edit-2b-v1-q4_k_m': true,
          'openwhispr-text-edit-4b-v1-q4_k_m': false,
        },
        appleFmReady: true,
      }),
    );
    expect(choice).toEqual({
      engine: 'openwhispr-gguf',
      modelId: 'openwhispr-text-edit-2b-v1-q4_k_m',
    });
  });

  it('falls back seamlessly to Apple Intelligence when no OpenWhispr Text Edit model is downloaded', () => {
    expect(selectLocalCleanupEngine(makeAvailability({ appleFmReady: true }))).toEqual({
      engine: 'apple-fm',
    });
  });

  it('respects an explicit Apple Intelligence pick even when Text Edit models are downloaded', () => {
    const choice = selectLocalCleanupEngine(
      makeAvailability({
        downloaded: {
          'openwhispr-text-edit-0.8b-v1-q8_0': true,
          'openwhispr-text-edit-2b-v1-q4_k_m': true,
          'openwhispr-text-edit-4b-v1-q4_k_m': false,
        },
        appleFmReady: true,
      }),
      'apple-fm',
    );
    expect(choice).toEqual({ engine: 'apple-fm' });
  });

  it('respects an explicit Text Edit model pick over the RAM-recommended model', () => {
    const choice = selectLocalCleanupEngine(
      makeAvailability({
        downloaded: {
          'openwhispr-text-edit-0.8b-v1-q8_0': true,
          'openwhispr-text-edit-2b-v1-q4_k_m': true,
          'openwhispr-text-edit-4b-v1-q4_k_m': false,
        },
      }),
      'openwhispr-text-edit-0.8b-v1-q8_0',
    );
    expect(choice).toEqual({
      engine: 'openwhispr-gguf',
      modelId: 'openwhispr-text-edit-0.8b-v1-q8_0',
    });
  });

  it('picks a downloaded model made for the device RAM before a larger one in Automatic mode', () => {
    const downloaded = {
      'openwhispr-text-edit-0.8b-v1-q8_0': true,
      'openwhispr-text-edit-2b-v1-q4_k_m': false,
      'openwhispr-text-edit-4b-v1-q4_k_m': true,
    };
    expect(selectLocalCleanupEngine(makeAvailability({ downloaded }))).toEqual({
      engine: 'openwhispr-gguf',
      modelId: 'openwhispr-text-edit-0.8b-v1-q8_0',
    });
    expect(
      selectLocalCleanupEngine(
        makeAvailability({ downloaded }),
        'openwhispr-text-edit-4b-v1-q4_k_m',
      ),
    ).toEqual({ engine: 'openwhispr-gguf', modelId: 'openwhispr-text-edit-4b-v1-q4_k_m' });
    expect(
      selectLocalCleanupEngine(
        makeAvailability({
          downloaded: { ...downloaded, 'openwhispr-text-edit-0.8b-v1-q8_0': false },
        }),
      ),
    ).toEqual({ engine: 'openwhispr-gguf', modelId: 'openwhispr-text-edit-4b-v1-q4_k_m' });
  });

  it('returns none with the hardware-recommended model when neither Text Edit nor Apple Intelligence is ready', () => {
    expect(
      selectLocalCleanupEngine(
        makeAvailability({ appleFmReady: false, totalMemoryBytes: 8 * GIB }),
      ),
    ).toEqual({
      engine: 'none',
      preferred: 'openwhispr-text-edit-2b-v1-q4_k_m',
    });
    expect(
      selectLocalCleanupEngine(
        makeAvailability({ appleFmReady: false, totalMemoryBytes: 6 * GIB }),
      ),
    ).toEqual({
      engine: 'none',
      preferred: 'openwhispr-text-edit-0.8b-v1-q8_0',
    });
    expect(
      selectLocalCleanupEngine(makeAvailability({ appleFmReady: false, totalMemoryBytes: null })),
    ).toEqual({
      engine: 'none',
      preferred: 'openwhispr-text-edit-0.8b-v1-q8_0',
    });
  });
});

describe('getLocalCleanupCatalog', () => {
  it('places the RAM-recommended OpenWhispr Text Edit model first and marks it recommended', () => {
    const on8Gb = getLocalCleanupCatalog(makeAvailability({ totalMemoryBytes: 8 * GIB }));
    expect(on8Gb[0].key).toBe('openwhispr-text-edit-2b-v1-q4_k_m');
    expect(on8Gb[0].recommended).toBe(true);
    expect(on8Gb.filter((m) => m.recommended)).toHaveLength(1);

    const on6Gb = getLocalCleanupCatalog(makeAvailability({ totalMemoryBytes: 6 * GIB }));
    expect(on6Gb[0].key).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(on6Gb[0].recommended).toBe(true);
  });

  it('returns empty list when llama.rn is unavailable', () => {
    expect(getLocalCleanupCatalog(makeAvailability({ llamaSupported: false }))).toEqual([]);
  });
});

describe('capDictionaryForLocalGguf', () => {
  it('preserves small personal and shared dictionaries unchanged', () => {
    expect(
      capDictionaryForLocalGguf({ personal: ['OpenWhispr', 'Piha'], shared: ['Acme'] }),
    ).toEqual({ personal: ['OpenWhispr', 'Piha'], shared: ['Acme'] });
  });

  it('caps large dictionaries to fit within the GGUF context budget', () => {
    const personal = Array.from({ length: 150 }, (_, i) => `PersonalTerm${i}`);
    const shared = Array.from({ length: 100 }, (_, i) => `SharedTerm${i}`);
    const capped = capDictionaryForLocalGguf({ personal, shared });
    expect(capped.personal.length).toBeLessThanOrEqual(MAX_GGUF_PERSONAL_WORDS);
    expect(capped.shared.length).toBeLessThanOrEqual(MAX_GGUF_SHARED_WORDS);
    const totalChars = capped.personal.join(', ').length + JSON.stringify(capped.shared).length;
    expect(totalChars).toBeLessThanOrEqual(MAX_GGUF_DICTIONARY_CHARS + 10);
  });
});
