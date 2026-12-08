import {
  getLocalCleanupCatalog,
  recommendedCleanupModelKey,
  selectLocalCleanupEngine,
  type LocalCleanupAvailability,
} from '../localCleanupCatalog';

const {
  patchAsrManagerSource,
  ASR_MANAGER_UNPATCHED,
  ASR_MANAGER_PATCHED,
} = require('../../../scripts/ensure-patched-fluidaudio');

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
  it('recommends OpenWhispr Text Edit 2B on 8 GB+ devices and when RAM is unknown', () => {
    expect(recommendedCleanupModelKey(8 * GIB)).toBe('openwhispr-text-edit-2b-v1-q4_k_m');
    expect(recommendedCleanupModelKey(12 * GIB)).toBe('openwhispr-text-edit-2b-v1-q4_k_m');
    expect(recommendedCleanupModelKey(null)).toBe('openwhispr-text-edit-2b-v1-q4_k_m');
    expect(recommendedCleanupModelKey(undefined)).toBe('openwhispr-text-edit-2b-v1-q4_k_m');
  });

  it('recommends OpenWhispr Text Edit 0.8B on < 8 GB iPhones to stay under iOS Jetsam limits', () => {
    expect(recommendedCleanupModelKey(6 * GIB)).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(recommendedCleanupModelKey(4 * GIB)).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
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

describe('ensure-patched-fluidaudio', () => {
  it('patches FluidAudio AsrManager.swift idempotently for 8,198-token Ribbon 1 vocabularies', () => {
    const sample = `func decode() {\n${ASR_MANAGER_UNPATCHED}\n}\n`;
    const once = patchAsrManagerSource(sample);
    expect(once).toContain(ASR_MANAGER_PATCHED);
    expect(patchAsrManagerSource(once)).toBe(once);
  });
});
