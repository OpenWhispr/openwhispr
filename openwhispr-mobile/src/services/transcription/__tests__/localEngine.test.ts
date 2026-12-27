import {
  PARAKEET_V3_LANGUAGES,
  localModelCoversLanguages,
  localModelTakesPick,
  preferredEngineForLanguages,
  selectLocalEngine,
  type LocalEngineAvailability,
} from '../localEngine';

const all = (overrides: Partial<LocalEngineAvailability> = {}): LocalEngineAvailability => ({
  parakeetSupported: true,
  ribbon1Downloaded: true,
  parakeetV2Downloaded: true,
  parakeetV3Downloaded: true,
  whisperDownloaded: true,
  ...overrides,
});

describe('preferredEngineForLanguages', () => {
  it('routes English to OpenWhispr Ribbon 1 by default', () => {
    expect(preferredEngineForLanguages(['en'])).toEqual({
      engine: 'parakeet',
      version: 'ribbon-1',
    });
  });

  it('strips regions and dedupes before deciding', () => {
    expect(preferredEngineForLanguages(['en-US', 'en-GB'])).toEqual({
      engine: 'parakeet',
      version: 'ribbon-1',
    });
  });

  it('routes European languages and multi-selections inside the 25-language set to Ribbon 1', () => {
    for (const code of ['de', 'fr', 'es', 'uk', 'mt']) {
      expect(preferredEngineForLanguages([code])).toEqual({
        engine: 'parakeet',
        version: 'ribbon-1',
      });
    }
    expect(preferredEngineForLanguages(['en', 'de'])).toEqual({
      engine: 'parakeet',
      version: 'ribbon-1',
    });
    expect(preferredEngineForLanguages(['fr', 'it', 'pt'])).toEqual({
      engine: 'parakeet',
      version: 'ribbon-1',
    });
  });

  it('routes auto/empty and languages outside Ribbon 1 to Whisper', () => {
    expect(preferredEngineForLanguages([])).toEqual({ engine: 'whisper' });
    expect(preferredEngineForLanguages(['auto'])).toEqual({ engine: 'whisper' });
    expect(preferredEngineForLanguages(['he'])).toEqual({ engine: 'whisper' });
    expect(preferredEngineForLanguages(['en', 'he'])).toEqual({ engine: 'whisper' });
  });

  it('covers 25 Ribbon 1 / Parakeet v3 languages', () => {
    expect(PARAKEET_V3_LANGUAGES.size).toBe(25);
    expect(PARAKEET_V3_LANGUAGES.has('he')).toBe(false);
  });
});

describe('selectLocalEngine', () => {
  it('prefers Ribbon 1 for English and European languages when downloaded', () => {
    expect(selectLocalEngine(['en'], all())).toEqual({
      engine: 'parakeet',
      version: 'ribbon-1',
    });
    expect(selectLocalEngine(['de'], all())).toEqual({
      engine: 'parakeet',
      version: 'ribbon-1',
    });
  });

  it('preserves existing Parakeet v2/v3 installs when Ribbon 1 is not yet downloaded', () => {
    expect(selectLocalEngine(['en'], all({ ribbon1Downloaded: false }))).toEqual({
      engine: 'parakeet',
      version: 'v2',
    });
    expect(
      selectLocalEngine(['en'], all({ ribbon1Downloaded: false, parakeetV2Downloaded: false })),
    ).toEqual({
      engine: 'parakeet',
      version: 'v3',
    });
    expect(selectLocalEngine(['de'], all({ ribbon1Downloaded: false }))).toEqual({
      engine: 'parakeet',
      version: 'v3',
    });
  });

  it('falls back to Whisper when Parakeet/Ribbon models are not downloaded', () => {
    expect(
      selectLocalEngine(
        ['en'],
        all({
          ribbon1Downloaded: false,
          parakeetV2Downloaded: false,
          parakeetV3Downloaded: false,
        }),
      ),
    ).toEqual({ engine: 'whisper' });
    expect(selectLocalEngine(['ja'], all())).toEqual({ engine: 'whisper' });
  });

  it('reports the missing preferred model when nothing is downloaded', () => {
    const nothing = {
      ribbon1Downloaded: false,
      parakeetV2Downloaded: false,
      parakeetV3Downloaded: false,
      whisperDownloaded: false,
    };
    expect(selectLocalEngine(['en'], all(nothing))).toEqual({
      engine: 'none',
      preferred: 'openwhispr-ribbon-1',
    });
    expect(selectLocalEngine(['de'], all(nothing))).toEqual({
      engine: 'none',
      preferred: 'openwhispr-ribbon-1',
    });
    expect(selectLocalEngine(['ja'], all(nothing))).toEqual({
      engine: 'none',
      preferred: 'whisper',
    });
    expect(selectLocalEngine([], all(nothing))).toEqual({ engine: 'none', preferred: 'whisper' });
  });

  it('routes to Whisper when the native CoreML module is unsupported (Android/Expo Go)', () => {
    expect(selectLocalEngine(['en'], all({ parakeetSupported: false }))).toEqual({
      engine: 'whisper',
    });
    expect(
      selectLocalEngine(['en'], all({ parakeetSupported: false, whisperDownloaded: false })),
    ).toEqual({ engine: 'none', preferred: 'whisper' });
  });

  it('uses a downloaded model that misses a language rather than none at all', () => {
    expect(selectLocalEngine(['he'], all({ whisperDownloaded: false }))).toEqual({
      engine: 'parakeet',
      version: 'ribbon-1',
    });
    expect(
      selectLocalEngine(
        ['de'],
        all({
          ribbon1Downloaded: false,
          parakeetV3Downloaded: false,
          whisperDownloaded: false,
        }),
      ),
    ).toEqual({ engine: 'parakeet', version: 'v2' });
  });
});

describe('localModelCoversLanguages', () => {
  it('limits each model to its supported languages', () => {
    expect(localModelCoversLanguages('openwhispr-ribbon-1', ['en', 'fr', 'de'])).toBe(true);
    expect(localModelCoversLanguages('openwhispr-ribbon-1', ['ja'])).toBe(false);
    expect(localModelCoversLanguages('parakeet-v2', ['en-US', 'en'])).toBe(true);
    expect(localModelCoversLanguages('parakeet-v2', ['en', 'fr'])).toBe(false);
    expect(localModelCoversLanguages('parakeet-v3', ['fr', 'de'])).toBe(true);
    expect(localModelCoversLanguages('parakeet-v3', ['he'])).toBe(false);
  });

  it('leaves auto-detect to Whisper in automatic mode', () => {
    expect(localModelCoversLanguages('openwhispr-ribbon-1', [])).toBe(false);
    expect(localModelCoversLanguages('parakeet-v2', [])).toBe(false);
    expect(localModelCoversLanguages('parakeet-v3', ['auto'])).toBe(false);
    expect(localModelCoversLanguages('whisper-base', [])).toBe(true);
    expect(localModelCoversLanguages('whisper-base', ['he', 'fr'])).toBe(true);
  });
});

describe('localModelTakesPick', () => {
  it('lets multilingual models (Ribbon 1, Parakeet v3) take auto-detect when picked, but not v2', () => {
    expect(localModelTakesPick('openwhispr-ribbon-1', [])).toBe(true);
    expect(localModelTakesPick('openwhispr-ribbon-1', ['auto'])).toBe(true);
    expect(localModelTakesPick('parakeet-v3', [])).toBe(true);
    expect(localModelTakesPick('parakeet-v2', [])).toBe(false);
  });

  it('still refuses a language outside the model', () => {
    expect(localModelTakesPick('openwhispr-ribbon-1', ['he'])).toBe(false);
    expect(localModelTakesPick('parakeet-v3', ['he'])).toBe(false);
    expect(localModelTakesPick('parakeet-v2', ['fr'])).toBe(false);
  });
});

describe('selectLocalEngine with a picked model', () => {
  it('uses a downloaded picked model over the automatic choice', () => {
    expect(selectLocalEngine(['fr'], all(), 'whisper-base')).toEqual({ engine: 'whisper' });
    expect(selectLocalEngine(['en'], all(), 'parakeet-v2')).toEqual({
      engine: 'parakeet',
      version: 'v2',
    });
  });

  it('keeps a picked Ribbon 1 or Parakeet v3 on auto-detect while Whisper base is downloaded', () => {
    expect(selectLocalEngine([], all(), 'openwhispr-ribbon-1')).toEqual({
      engine: 'parakeet',
      version: 'ribbon-1',
    });
    expect(selectLocalEngine([], all(), 'parakeet-v3')).toEqual({
      engine: 'parakeet',
      version: 'v3',
    });
  });

  it('falls back to the automatic choice when the picked model is missing or unsupported', () => {
    expect(selectLocalEngine(['en'], all({ parakeetV3Downloaded: false }), 'parakeet-v3')).toEqual({
      engine: 'parakeet',
      version: 'ribbon-1',
    });
    expect(selectLocalEngine(['fr'], all(), 'parakeet-v2')).toEqual({
      engine: 'parakeet',
      version: 'ribbon-1',
    });
    expect(
      selectLocalEngine(['en'], all({ parakeetSupported: false }), 'openwhispr-ribbon-1'),
    ).toEqual({
      engine: 'whisper',
    });
  });
});

describe('Parakeet 110M', () => {
  const only110m = (overrides: Partial<LocalEngineAvailability> = {}): LocalEngineAvailability =>
    all({
      ribbon1Downloaded: false,
      parakeetV2Downloaded: false,
      parakeetV3Downloaded: false,
      parakeet110mDownloaded: true,
      whisperDownloaded: false,
      ...overrides,
    });

  it('covers English only and takes no auto-detect', () => {
    expect(localModelCoversLanguages('parakeet-110m', ['en-US', 'en'])).toBe(true);
    expect(localModelCoversLanguages('parakeet-110m', ['en', 'fr'])).toBe(false);
    expect(localModelTakesPick('parakeet-110m', [])).toBe(false);
  });

  it('runs English when it is the only model installed', () => {
    expect(selectLocalEngine(['en'], only110m())).toEqual({ engine: 'parakeet', version: '110m' });
  });

  it('yields to the larger models in automatic mode', () => {
    expect(selectLocalEngine(['en'], all({ parakeet110mDownloaded: true }))).toEqual({
      engine: 'parakeet',
      version: 'ribbon-1',
    });
  });

  it('yields to Parakeet v2 and v3, and runs ahead of Whisper, for English', () => {
    expect(selectLocalEngine(['en'], only110m({ parakeetV2Downloaded: true }))).toEqual({
      engine: 'parakeet',
      version: 'v2',
    });
    expect(selectLocalEngine(['en'], only110m({ parakeetV3Downloaded: true }))).toEqual({
      engine: 'parakeet',
      version: 'v3',
    });
    expect(selectLocalEngine(['en'], only110m({ whisperDownloaded: true }))).toEqual({
      engine: 'parakeet',
      version: '110m',
    });
  });

  it('runs when picked, and falls back once it is deleted', () => {
    expect(
      selectLocalEngine(['en'], all({ parakeet110mDownloaded: true }), 'parakeet-110m'),
    ).toEqual({ engine: 'parakeet', version: '110m' });
    expect(selectLocalEngine(['en'], all(), 'parakeet-110m')).toEqual({
      engine: 'parakeet',
      version: 'ribbon-1',
    });
  });

  it('leaves languages it cannot cover to Whisper base', () => {
    expect(selectLocalEngine(['fr'], only110m({ whisperDownloaded: true }))).toEqual({
      engine: 'whisper',
    });
  });
});
