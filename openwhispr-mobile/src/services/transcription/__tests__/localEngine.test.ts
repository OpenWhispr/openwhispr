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
  parakeetV2Downloaded: true,
  parakeetV3Downloaded: true,
  whisperDownloaded: true,
  ...overrides,
});

describe('preferredEngineForLanguages', () => {
  it('routes exactly English to Parakeet v2', () => {
    expect(preferredEngineForLanguages(['en'])).toEqual({ engine: 'parakeet', version: 'v2' });
  });

  it('strips regions and dedupes before deciding', () => {
    expect(preferredEngineForLanguages(['en-US', 'en-GB'])).toEqual({
      engine: 'parakeet',
      version: 'v2',
    });
  });

  it('routes a single v3 language to Parakeet v3', () => {
    for (const code of ['de', 'fr', 'es', 'uk', 'mt']) {
      expect(preferredEngineForLanguages([code])).toEqual({ engine: 'parakeet', version: 'v3' });
    }
  });

  it('routes a multi-selection fully inside v3 to Parakeet v3 (incl. English)', () => {
    expect(preferredEngineForLanguages(['en', 'de'])).toEqual({
      engine: 'parakeet',
      version: 'v3',
    });
    expect(preferredEngineForLanguages(['fr', 'it', 'pt'])).toEqual({
      engine: 'parakeet',
      version: 'v3',
    });
  });

  it('routes mixed selections with any non-v3 language to Whisper', () => {
    expect(preferredEngineForLanguages(['en', 'he'])).toEqual({ engine: 'whisper' });
    expect(preferredEngineForLanguages(['en', 'ja'])).toEqual({ engine: 'whisper' });
  });

  it('routes auto/empty and unsupported single languages to Whisper', () => {
    expect(preferredEngineForLanguages([])).toEqual({ engine: 'whisper' });
    expect(preferredEngineForLanguages(['auto'])).toEqual({ engine: 'whisper' });
    expect(preferredEngineForLanguages(['ja'])).toEqual({ engine: 'whisper' });
    expect(preferredEngineForLanguages(['zh-CN'])).toEqual({ engine: 'whisper' });
  });

  it('covers exactly the 25 official v3 languages', () => {
    expect(PARAKEET_V3_LANGUAGES.size).toBe(25);
    expect(PARAKEET_V3_LANGUAGES.has('he')).toBe(false);
    expect(PARAKEET_V3_LANGUAGES.has('sr')).toBe(false);
  });
});

describe('selectLocalEngine', () => {
  it('uses the preferred Parakeet when downloaded', () => {
    expect(selectLocalEngine(['en'], all())).toEqual({ engine: 'parakeet', version: 'v2' });
    expect(selectLocalEngine(['de'], all())).toEqual({ engine: 'parakeet', version: 'v3' });
  });

  it('falls back to the next downloaded model that covers the languages', () => {
    expect(selectLocalEngine(['en'], all({ parakeetV2Downloaded: false }))).toEqual({
      engine: 'parakeet',
      version: 'v3',
    });
    expect(
      selectLocalEngine(['en'], all({ parakeetV2Downloaded: false, parakeetV3Downloaded: false })),
    ).toEqual({ engine: 'whisper' });
    expect(selectLocalEngine(['de'], all({ parakeetV3Downloaded: false }))).toEqual({
      engine: 'whisper',
    });
  });

  it('uses Parakeet v3 for English when it is the only model downloaded', () => {
    expect(
      selectLocalEngine(['en'], all({ parakeetV2Downloaded: false, whisperDownloaded: false })),
    ).toEqual({ engine: 'parakeet', version: 'v3' });
  });

  it('reports the missing preferred model when nothing is downloaded', () => {
    const nothing = {
      parakeetV2Downloaded: false,
      parakeetV3Downloaded: false,
      whisperDownloaded: false,
    };
    expect(selectLocalEngine(['en'], all(nothing))).toEqual({
      engine: 'none',
      preferred: 'parakeet-v2',
    });
    expect(selectLocalEngine(['de'], all(nothing))).toEqual({
      engine: 'none',
      preferred: 'parakeet-v3',
    });
    expect(selectLocalEngine([], all(nothing))).toEqual({ engine: 'none', preferred: 'whisper' });
  });

  it('always routes to Whisper when the native module is unsupported (Android/Expo Go)', () => {
    expect(selectLocalEngine(['en'], all({ parakeetSupported: false }))).toEqual({
      engine: 'whisper',
    });
    expect(
      selectLocalEngine(['en'], all({ parakeetSupported: false, whisperDownloaded: false })),
    ).toEqual({ engine: 'none', preferred: 'whisper' });
  });

  it('uses a downloaded model that misses a language rather than none at all', () => {
    expect(selectLocalEngine(['ja'], all({ whisperDownloaded: false }))).toEqual({
      engine: 'parakeet',
      version: 'v3',
    });
    expect(
      selectLocalEngine([], all({ parakeetV2Downloaded: false, whisperDownloaded: false })),
    ).toEqual({ engine: 'parakeet', version: 'v3' });
    expect(
      selectLocalEngine(['de'], all({ parakeetV3Downloaded: false, whisperDownloaded: false })),
    ).toEqual({ engine: 'parakeet', version: 'v2' });
  });
});

describe('localModelCoversLanguages', () => {
  it('limits Parakeet v2 to English', () => {
    expect(localModelCoversLanguages('parakeet-v2', ['en-US', 'en'])).toBe(true);
    expect(localModelCoversLanguages('parakeet-v2', ['en', 'fr'])).toBe(false);
  });

  it('limits Parakeet v3 to its languages', () => {
    expect(localModelCoversLanguages('parakeet-v3', ['fr', 'de'])).toBe(true);
    expect(localModelCoversLanguages('parakeet-v3', ['he'])).toBe(false);
  });

  it('leaves auto-detect to Whisper', () => {
    expect(localModelCoversLanguages('parakeet-v2', [])).toBe(false);
    expect(localModelCoversLanguages('parakeet-v3', ['auto'])).toBe(false);
    expect(localModelCoversLanguages('whisper-base', [])).toBe(true);
    expect(localModelCoversLanguages('whisper-base', ['he', 'fr'])).toBe(true);
  });
});

describe('localModelTakesPick', () => {
  it('takes what the model covers', () => {
    expect(localModelTakesPick('parakeet-v2', ['en'])).toBe(true);
    expect(localModelTakesPick('parakeet-v3', ['fr', 'de'])).toBe(true);
    expect(localModelTakesPick('whisper-base', [])).toBe(true);
  });

  it('lets Parakeet v3 take auto-detect, but not v2', () => {
    expect(localModelTakesPick('parakeet-v3', [])).toBe(true);
    expect(localModelTakesPick('parakeet-v3', ['auto'])).toBe(true);
    expect(localModelTakesPick('parakeet-v2', [])).toBe(false);
  });

  it('still refuses a language outside the model', () => {
    expect(localModelTakesPick('parakeet-v3', ['he'])).toBe(false);
    expect(localModelTakesPick('parakeet-v2', ['fr'])).toBe(false);
  });
});

describe('selectLocalEngine with a picked model', () => {
  it('uses a downloaded model that covers the languages over the automatic choice', () => {
    expect(selectLocalEngine(['fr'], all(), 'whisper-base')).toEqual({ engine: 'whisper' });
    expect(selectLocalEngine(['en'], all(), 'parakeet-v3')).toEqual({
      engine: 'parakeet',
      version: 'v3',
    });
  });

  // The keyboard runs Parakeet only, so resolving this to Whisper handed every take to the app.
  it('keeps a picked Parakeet v3 on auto-detect while Whisper base is downloaded', () => {
    expect(selectLocalEngine([], all(), 'parakeet-v3')).toEqual({
      engine: 'parakeet',
      version: 'v3',
    });
    expect(selectLocalEngine(['auto'], all(), 'parakeet-v3')).toEqual({
      engine: 'parakeet',
      version: 'v3',
    });
  });

  it('leaves auto-detect to Whisper for Automatic and for a picked Parakeet v2', () => {
    expect(selectLocalEngine([], all())).toEqual({ engine: 'whisper' });
    expect(selectLocalEngine([], all(), 'parakeet-v2')).toEqual({ engine: 'whisper' });
  });

  it('falls back to the automatic choice when the picked model is not downloaded', () => {
    expect(selectLocalEngine(['en'], all({ parakeetV3Downloaded: false }), 'parakeet-v3')).toEqual({
      engine: 'parakeet',
      version: 'v2',
    });
  });

  it('falls back to the automatic choice when the picked model misses a language', () => {
    expect(selectLocalEngine(['fr'], all(), 'parakeet-v2')).toEqual({
      engine: 'parakeet',
      version: 'v3',
    });
  });

  it('falls back when Parakeet is unavailable on this device', () => {
    expect(selectLocalEngine(['en'], all({ parakeetSupported: false }), 'parakeet-v2')).toEqual({
      engine: 'whisper',
    });
  });
});
