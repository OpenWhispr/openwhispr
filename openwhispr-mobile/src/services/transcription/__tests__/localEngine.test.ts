import {
  COHERE_NANO_LANGUAGES,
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
  cohereSupported: true,
  cohereNanoDownloaded: true,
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

  it('routes CJK, Arabic, Vietnamese, and mixes within Cohere 14 languages to Cohere Transcribe 2 Nano', () => {
    for (const code of ['ja', 'zh-CN', 'ko', 'ar', 'vi']) {
      expect(preferredEngineForLanguages([code])).toEqual({ engine: 'cohere' });
    }
    expect(preferredEngineForLanguages(['en', 'ja'])).toEqual({ engine: 'cohere' });
    expect(preferredEngineForLanguages(['en', 'zh'])).toEqual({ engine: 'cohere' });
  });

  it('routes auto/empty and languages outside both Ribbon 1 and Cohere to Whisper', () => {
    expect(preferredEngineForLanguages([])).toEqual({ engine: 'whisper' });
    expect(preferredEngineForLanguages(['auto'])).toEqual({ engine: 'whisper' });
    expect(preferredEngineForLanguages(['he'])).toEqual({ engine: 'whisper' });
    expect(preferredEngineForLanguages(['en', 'he'])).toEqual({ engine: 'whisper' });
  });

  it('covers 25 Ribbon 1 / Parakeet v3 languages and 14 Cohere Nano languages', () => {
    expect(PARAKEET_V3_LANGUAGES.size).toBe(25);
    expect(PARAKEET_V3_LANGUAGES.has('he')).toBe(false);
    expect(COHERE_NANO_LANGUAGES.size).toBe(14);
    expect(COHERE_NANO_LANGUAGES.has('ja')).toBe(true);
    expect(COHERE_NANO_LANGUAGES.has('he')).toBe(false);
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

  it('prefers Cohere Transcribe 2 Nano for CJK, Arabic, and Vietnamese when downloaded', () => {
    expect(selectLocalEngine(['ja'], all())).toEqual({ engine: 'cohere' });
    expect(selectLocalEngine(['ar'], all())).toEqual({ engine: 'cohere' });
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

  it('falls back to Cohere or Whisper when Parakeet/Ribbon models are not downloaded', () => {
    expect(
      selectLocalEngine(
        ['en'],
        all({
          ribbon1Downloaded: false,
          parakeetV2Downloaded: false,
          parakeetV3Downloaded: false,
        }),
      ),
    ).toEqual({ engine: 'cohere' });
    expect(
      selectLocalEngine(
        ['en'],
        all({
          ribbon1Downloaded: false,
          parakeetV2Downloaded: false,
          parakeetV3Downloaded: false,
          cohereNanoDownloaded: false,
        }),
      ),
    ).toEqual({ engine: 'whisper' });
    expect(
      selectLocalEngine(
        ['ja'],
        all({
          cohereNanoDownloaded: false,
        }),
      ),
    ).toEqual({ engine: 'whisper' });
  });

  it('reports the missing preferred model when nothing is downloaded', () => {
    const nothing = {
      ribbon1Downloaded: false,
      parakeetV2Downloaded: false,
      parakeetV3Downloaded: false,
      cohereNanoDownloaded: false,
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
      preferred: 'cohere-transcribe-2.0-nano',
    });
    expect(selectLocalEngine([], all(nothing))).toEqual({ engine: 'none', preferred: 'whisper' });
  });

  it('routes to Whisper when native CoreML/ONNX modules are unsupported (Android/Expo Go)', () => {
    expect(
      selectLocalEngine(['en'], all({ parakeetSupported: false, cohereSupported: false })),
    ).toEqual({
      engine: 'whisper',
    });
    expect(
      selectLocalEngine(
        ['en'],
        all({ parakeetSupported: false, cohereSupported: false, whisperDownloaded: false }),
      ),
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
          cohereNanoDownloaded: false,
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
    expect(localModelCoversLanguages('cohere-transcribe-2.0-nano', ['ja', 'en'])).toBe(true);
    expect(localModelCoversLanguages('cohere-transcribe-2.0-nano', ['he'])).toBe(false);
    expect(localModelCoversLanguages('parakeet-v2', ['en-US', 'en'])).toBe(true);
    expect(localModelCoversLanguages('parakeet-v2', ['en', 'fr'])).toBe(false);
    expect(localModelCoversLanguages('parakeet-v3', ['fr', 'de'])).toBe(true);
    expect(localModelCoversLanguages('parakeet-v3', ['he'])).toBe(false);
  });

  it('leaves auto-detect to Whisper in automatic mode', () => {
    expect(localModelCoversLanguages('openwhispr-ribbon-1', [])).toBe(false);
    expect(localModelCoversLanguages('cohere-transcribe-2.0-nano', [])).toBe(false);
    expect(localModelCoversLanguages('parakeet-v2', [])).toBe(false);
    expect(localModelCoversLanguages('parakeet-v3', ['auto'])).toBe(false);
    expect(localModelCoversLanguages('whisper-base', [])).toBe(true);
    expect(localModelCoversLanguages('whisper-base', ['he', 'fr'])).toBe(true);
  });
});

describe('localModelTakesPick', () => {
  it('lets multilingual models (Ribbon 1, Parakeet v3, Cohere) take auto-detect when picked, but not v2', () => {
    expect(localModelTakesPick('openwhispr-ribbon-1', [])).toBe(true);
    expect(localModelTakesPick('openwhispr-ribbon-1', ['auto'])).toBe(true);
    expect(localModelTakesPick('cohere-transcribe-2.0-nano', [])).toBe(true);
    expect(localModelTakesPick('parakeet-v3', [])).toBe(true);
    expect(localModelTakesPick('parakeet-v2', [])).toBe(false);
  });

  it('still refuses a language outside the model', () => {
    expect(localModelTakesPick('openwhispr-ribbon-1', ['he'])).toBe(false);
    expect(localModelTakesPick('cohere-transcribe-2.0-nano', ['he'])).toBe(false);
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
    expect(selectLocalEngine(['en'], all(), 'cohere-transcribe-2.0-nano')).toEqual({
      engine: 'cohere',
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
      selectLocalEngine(
        ['en'],
        all({ parakeetSupported: false, cohereSupported: false }),
        'openwhispr-ribbon-1',
      ),
    ).toEqual({
      engine: 'whisper',
    });
  });
});

describe('selectLocalEngine with requireWordTimestamps', () => {
  it('excludes Cohere for CJK/Arabic/Vietnamese and falls back to Whisper when installed', () => {
    for (const code of ['ja', 'zh', 'ko', 'ar', 'vi']) {
      expect(selectLocalEngine([code], all(), undefined, { requireWordTimestamps: true })).toEqual({
        engine: 'whisper',
      });
    }
  });

  it('ignores an explicit Cohere pick and falls back to Ribbon/Parakeet or Whisper', () => {
    expect(
      selectLocalEngine(['en'], all(), 'cohere-transcribe-2.0-nano', {
        requireWordTimestamps: true,
      }),
    ).toEqual({ engine: 'parakeet', version: 'ribbon-1' });

    expect(
      selectLocalEngine(
        ['en'],
        all({
          ribbon1Downloaded: false,
          parakeetV2Downloaded: false,
          parakeetV3Downloaded: false,
        }),
        'cohere-transcribe-2.0-nano',
        { requireWordTimestamps: true },
      ),
    ).toEqual({ engine: 'whisper' });
  });

  it('never falls back to Cohere via uncovered fallback and recommends Whisper when Cohere-only', () => {
    const cohereOnly = all({
      ribbon1Downloaded: false,
      parakeetV2Downloaded: false,
      parakeetV3Downloaded: false,
      whisperDownloaded: false,
      cohereNanoDownloaded: true,
    });
    expect(
      selectLocalEngine(['ja'], cohereOnly, undefined, { requireWordTimestamps: true }),
    ).toEqual({
      engine: 'none',
      preferred: 'whisper',
    });
    expect(
      selectLocalEngine(['en'], cohereOnly, undefined, { requireWordTimestamps: true }),
    ).toEqual({
      engine: 'none',
      preferred: 'openwhispr-ribbon-1',
    });
  });

  it('asks for Whisper instead of running a Cohere-covered language through a model that misses it', () => {
    // Cohere handles Japanese dictation here, so Ribbon 1 standing in for the meeting would be a
    // silent downgrade to a model that cannot transcribe the language.
    expect(
      selectLocalEngine(['ja'], all({ whisperDownloaded: false }), undefined, {
        requireWordTimestamps: true,
      }),
    ).toEqual({ engine: 'none', preferred: 'whisper' });
    expect(
      selectLocalEngine(['ja', 'en'], all({ whisperDownloaded: false }), undefined, {
        requireWordTimestamps: true,
      }),
    ).toEqual({ engine: 'none', preferred: 'whisper' });
  });

  it('still falls back to an installed Ribbon/Parakeet when no installed model covers the language', () => {
    expect(
      selectLocalEngine(
        ['ja'],
        all({ whisperDownloaded: false, cohereNanoDownloaded: false }),
        undefined,
        { requireWordTimestamps: true },
      ),
    ).toEqual({ engine: 'parakeet', version: 'ribbon-1' });
    // Hebrew is outside Cohere too, so the installed Cohere model changes nothing.
    expect(
      selectLocalEngine(['he'], all({ whisperDownloaded: false }), undefined, {
        requireWordTimestamps: true,
      }),
    ).toEqual({ engine: 'parakeet', version: 'ribbon-1' });
  });

  it('keeps a covering timestamp-capable model ahead of the Cohere-only guard', () => {
    expect(
      selectLocalEngine(['en'], all({ whisperDownloaded: false }), undefined, {
        requireWordTimestamps: true,
      }),
    ).toEqual({ engine: 'parakeet', version: 'ribbon-1' });
  });
});
