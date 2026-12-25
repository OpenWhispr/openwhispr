import fs from 'fs';
import path from 'path';
import {
  GROQ_PROMPT_BYTES,
  TRANSCRIBE_PROMPT_CHARS,
  UNSUPPORTED_PROMPT_ERROR_RE,
  WHISPER_DECODER_PROMPT_CHARS,
  WHISPER_PROMPT_CHARS,
  dictionaryPromptLength,
  dictionaryPromptLimit,
  dictionaryReachesTranscriptionModel,
  formatDictionaryPrompt,
  isParakeetModel,
  isUnsupportedPromptError,
  promptLimitKeepingPersonal,
  sharedDictionaryPromptChars,
  utf8ByteLength,
} from '../transcriptionPromptCap';

describe('dictionaryPromptLimit', () => {
  it('caps Groq by provider id and by a custom endpoint on api.groq.com', (): void => {
    expect(
      dictionaryPromptLimit({
        providerId: 'groq',
        endpoint: 'https://api.groq.com/openai/v1',
        modelId: 'whisper-large-v3-turbo',
      }),
    ).toBe(GROQ_PROMPT_BYTES);
    expect(
      dictionaryPromptLimit({
        providerId: 'custom',
        endpoint: 'https://api.groq.com/openai/v1',
        modelId: 'gpt-4o-transcribe',
      }),
    ).toBe(GROQ_PROMPT_BYTES);
  });

  it('matches Groq by host, not by a substring anywhere in the URL', (): void => {
    expect(
      dictionaryPromptLimit({
        providerId: 'custom',
        endpoint: 'https://api.groq.com.example.net/v1',
        modelId: 'whisper-1',
      }),
    ).toBe(WHISPER_PROMPT_CHARS);
  });

  it('gives gpt-4o transcribe models the generous budget, case-insensitively', (): void => {
    expect(
      dictionaryPromptLimit({
        providerId: 'openai',
        endpoint: 'https://api.openai.com/v1',
        modelId: 'GPT-4o-mini-transcribe',
      }),
    ).toBe(TRANSCRIBE_PROMPT_CHARS);
  });

  it('falls back to the Whisper budget for everything else', (): void => {
    expect(
      dictionaryPromptLimit({
        providerId: 'openai',
        endpoint: 'https://api.openai.com/v1',
        modelId: 'whisper-1',
      }),
    ).toBe(WHISPER_PROMPT_CHARS);
    expect(
      dictionaryPromptLimit({
        providerId: 'custom',
        endpoint: 'http://192.168.1.10:8080/v1',
        modelId: 'large-v3',
      }),
    ).toBe(WHISPER_PROMPT_CHARS);
  });
});

describe('formatDictionaryPrompt', () => {
  it('leaves a personal-only list that fits unchanged', (): void => {
    expect(formatDictionaryPrompt([['a', 'b'], [], []], 900)).toBe('a, b');
  });

  it('ends with personal words when over budget', (): void => {
    const workspace = Array.from({ length: 300 }, (_, i) => `ws${String(i).padStart(8, '0')}`);
    const prompt = formatDictionaryPrompt([['Piha', 'Biscuit'], [], workspace], 900);
    expect(prompt.endsWith('Piha, Biscuit')).toBe(true);
    expect(prompt.length).toBeLessThanOrEqual(900);
    expect(prompt.length).toBeGreaterThan(800);
    const words = prompt.split(', ');
    // The highest-priority workspace words are kept, in their own order.
    expect(words[0]).toBe('ws00000000');
    expect(words.indexOf('Piha')).toBeGreaterThan(words.findIndex((w) => w.startsWith('ws')));
  });

  it('keeps the higher tier last and drops whole words only', (): void => {
    expect(formatDictionaryPrompt([['P1'], ['S1'], ['W1']], 100)).toBe('W1, S1, P1');
    // 9 characters fit "S1, P1" and nothing more: W1 is dropped, not truncated.
    expect(formatDictionaryPrompt([['P1'], ['S1'], ['W1']], 9)).toBe('S1, P1');
  });

  it('stops at the first word that does not fit', (): void => {
    expect(formatDictionaryPrompt([['P1'], ['longer-space-word', 'S2'], ['W1']], 12)).toBe('P1');
  });

  it('returns an empty string for empty tiers', (): void => {
    expect(formatDictionaryPrompt([[], [], []], 900)).toBe('');
  });

  // BYOK caps its prompt at dictionaryPromptLimit(route). Unlike the
  // trimDictionaryPrompt it replaced, a word ending exactly on the budget is kept.
  it('keeps a word that ends exactly on the budget', (): void => {
    expect(formatDictionaryPrompt([['P1', 'S1', 'W1'], [], []], 6)).toBe('P1, S1');
  });

  // As trimDictionaryPrompt did: the head of the first entry, cut at its last comma if any.
  it('sends the first personal entry cut off when it alone is over the budget', (): void => {
    expect(formatDictionaryPrompt([['Kubernetes', 'k8s'], ['S1'], []], 4)).toBe('Kube');
    expect(formatDictionaryPrompt([['P1'], ['S1'], ['W1']], 1)).toBe('P');
    expect(formatDictionaryPrompt([['ab,cdefgh'], [], []], 5)).toBe('ab');
    // The same cases desktop's dictionaryPromptCap tests pin.
    expect(formatDictionaryPrompt([['x'.repeat(1000)], [], []], 890)).toBe('x'.repeat(890));
    expect(formatDictionaryPrompt([['Smith, John, Doe'], [], []], 13)).toBe('Smith, John');
    // A comma at index 0 is not a cut point.
    expect(formatDictionaryPrompt([[',abcdef'], [], []], 4)).toBe(',abc');
    expect(formatDictionaryPrompt([['Kubernetes'], [], []], 0)).toBe('');
    // Five UTF-16 units hold two emoji and half of a third; the half is left out.
    expect(formatDictionaryPrompt([['😀😀😀'], [], []], 5)).toBe('😀😀');
  });

  it('never cuts a shared word', (): void => {
    expect(formatDictionaryPrompt([[], ['Kubernetes'], []], 4)).toBe('');
  });

  it('stops the shared fill at sharedChars but keeps personal words to maxChars', (): void => {
    const tiers = [['P1'], ['S1', 'S2'], ['W1']];
    expect(formatDictionaryPrompt(tiers, 100, { sharedChars: 10 })).toBe('S1, S2, P1');
    expect(formatDictionaryPrompt(tiers, 100, { sharedChars: 9 })).toBe('S1, P1');
    // Personal words past sharedChars still fit; no shared word joins them.
    expect(formatDictionaryPrompt([['Piha', 'Biscuit'], ['S1'], []], 100, { sharedChars: 5 })).toBe(
      'Piha, Biscuit',
    );
  });

  it('stops the shared fill at sharedWords, space words first', (): void => {
    expect(formatDictionaryPrompt([['P1'], ['S1', 'S2'], ['W1']], 100, { sharedWords: 2 })).toBe(
      'S1, S2, P1',
    );
    expect(formatDictionaryPrompt([['P1'], ['S1'], ['W1', 'W2']], 100, { sharedWords: 2 })).toBe(
      'W1, S1, P1',
    );
  });

  it('stops the shared fill at totalTerms, counting the terms inside a personal entry', (): void => {
    // "Smith, John" is two terms to a provider that splits the prompt on commas.
    expect(
      formatDictionaryPrompt([['Smith, John', 'P2'], ['S1', 'S2'], []], 100, { totalTerms: 4 }),
    ).toBe('S1, Smith, John, P2');
  });

  it('never drops a personal word for the shared caps', (): void => {
    const personal = Array.from({ length: 150 }, (_, i) => `p${i}`);
    expect(
      formatDictionaryPrompt([personal, ['S1'], []], 10_000, {
        sharedChars: 5,
        sharedWords: 0,
        totalTerms: 100,
      }),
    ).toBe(personal.join(', '));
  });
});

describe('sharedDictionaryPromptChars', () => {
  it('caps Whisper-style budgets at the decoder window', (): void => {
    expect(sharedDictionaryPromptChars(WHISPER_PROMPT_CHARS)).toBe(WHISPER_DECODER_PROMPT_CHARS);
    expect(sharedDictionaryPromptChars(GROQ_PROMPT_BYTES)).toBe(WHISPER_DECODER_PROMPT_CHARS);
    expect(sharedDictionaryPromptChars(400)).toBe(400);
  });

  it('keeps budgets the model reads whole', (): void => {
    expect(sharedDictionaryPromptChars(TRANSCRIBE_PROMPT_CHARS)).toBe(TRANSCRIBE_PROMPT_CHARS);
  });
});

describe('promptLimitKeepingPersonal', () => {
  it('keeps the limit when the personal tier fits in it', (): void => {
    expect(promptLimitKeepingPersonal([['Piha', 'Biscuit'], ['S1'], []], 890)).toBe(890);
  });

  it('grows to the personal tier so personal words are never cut', (): void => {
    const personal = Array.from({ length: 200 }, (_, i) => `personal${i}`);
    const limit = promptLimitKeepingPersonal([personal, ['S1'], ['W1']], 890);
    expect(limit).toBe(personal.join(', ').length);
    expect(formatDictionaryPrompt([personal, ['S1'], ['W1']], limit)).toBe(personal.join(', '));
  });
});

describe('utf8ByteLength', () => {
  it('counts UTF-8 bytes per code point, as Groq does', (): void => {
    expect(utf8ByteLength('')).toBe(0);
    expect(utf8ByteLength('a')).toBe(1);
    expect(utf8ByteLength('é')).toBe(2);
    expect(utf8ByteLength('Ж')).toBe(2);
    expect(utf8ByteLength('中')).toBe(3);
    expect(utf8ByteLength('😀')).toBe(4);
    // A lone surrogate counts as the U+FFFD an encoder sends for it.
    expect(utf8ByteLength('\uD83D')).toBe(3);
    for (const text of ['Київ, Харків', 'Kubernetes, 中文, 😀👍🏽', 'a\uDC00b']) {
      expect(utf8ByteLength(text)).toBe(Buffer.byteLength(text, 'utf8'));
    }
  });
});

describe('dictionaryPromptLength', () => {
  it('counts bytes for Groq, by provider id and by a custom endpoint on api.groq.com', (): void => {
    for (const route of [
      { providerId: 'groq', endpoint: 'https://api.groq.com/openai/v1' },
      { providerId: 'custom', endpoint: 'https://api.groq.com/openai/v1' },
    ]) {
      expect(dictionaryPromptLength(route)('Ж')).toBe(2);
    }
  });

  it('counts .length for every other provider', (): void => {
    for (const route of [
      { providerId: 'openai', endpoint: 'https://api.openai.com/v1' },
      { providerId: 'custom', endpoint: 'https://api.groq.com.example.net/v1' },
    ]) {
      expect(dictionaryPromptLength(route)('Ж')).toBe(1);
    }
  });
});

describe('formatDictionaryPrompt on Groq', () => {
  const groq = dictionaryPromptLength({
    providerId: 'groq',
    endpoint: 'https://api.groq.com/openai/v1',
  });
  // Lists far over the budget, in scripts of two, three and four bytes per character.
  const cyrillic = Array.from({ length: 200 }, (_, i) => `Слово${i}`);
  const cjk = Array.from({ length: 200 }, (_, i) => `中文术语${i}`);
  const emoji = Array.from({ length: 200 }, (_, i) => `😀👍🏽${i}`);

  it.each([
    ['Cyrillic', cyrillic],
    ['CJK', cjk],
    ['emoji', emoji],
  ])('keeps a %s prompt within the byte budget, ending on whole terms', (_, words): void => {
    const prompt = formatDictionaryPrompt([words, [], []], GROQ_PROMPT_BYTES, { measure: groq });
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(GROQ_PROMPT_BYTES);
    // Greedy: the next word would not have fit.
    const kept = prompt.split(', ');
    expect(kept).toEqual(words.slice(0, kept.length));
    expect(Buffer.byteLength(`${prompt}, ${words[kept.length]}`)).toBeGreaterThan(
      GROQ_PROMPT_BYTES,
    );
  });

  it('counts the shared-word window in bytes too', (): void => {
    const prompt = formatDictionaryPrompt([['Piha'], cyrillic, []], GROQ_PROMPT_BYTES, {
      sharedChars: sharedDictionaryPromptChars(GROQ_PROMPT_BYTES),
      measure: groq,
    });
    expect(prompt.endsWith(', Piha')).toBe(true);
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(WHISPER_DECODER_PROMPT_CHARS);
    expect(Buffer.byteLength(prompt)).toBeGreaterThan(WHISPER_DECODER_PROMPT_CHARS - 16);
  });

  it('cuts an oversized first entry to the byte budget, between code points', (): void => {
    expect(formatDictionaryPrompt([['Ж'.repeat(1000)], [], []], 890, { measure: groq })).toBe(
      'Ж'.repeat(445),
    );
    // 890 bytes hold 222 four-byte emoji; the 223rd is left out whole.
    expect(formatDictionaryPrompt([['😀'.repeat(300)], [], []], 890, { measure: groq })).toBe(
      '😀'.repeat(222),
    );
    expect(formatDictionaryPrompt([['Київ, Харків'], [], []], 15, { measure: groq })).toBe('Київ');
  });

  it('leaves other providers counting characters, as before', (): void => {
    const prompt = formatDictionaryPrompt([cyrillic, [], []], GROQ_PROMPT_BYTES);
    expect(prompt.length).toBeLessThanOrEqual(GROQ_PROMPT_BYTES);
    expect(prompt.length).toBeGreaterThan(GROQ_PROMPT_BYTES - 12);
    expect(prompt).toBe(cyrillic.slice(0, prompt.split(', ').length).join(', '));
  });
});

describe('isParakeetModel and dictionaryReachesTranscriptionModel', () => {
  const customEndpoint = 'http://192.168.0.217:8000/v1';

  it('excludes Parakeet variants and OpenRouter endpoints', (): void => {
    for (const modelId of [
      'nvidia/parakeet-tdt-0.6b-v3',
      'nvidia/parakeet-tdt-0.6b-v3/',
      'NVIDIA/PARAKEET-TDT-0.6B-V3',
      'parakeet-tdt-0.6b-v3',
      'parakeet-tdt-0.6b-v3:fp16',
      'nvidia/parakeet-tdt_ctc-1.1b',
      'nvidia/parakeet-ctc-0.6b',
      'nvidia/parakeet-rnnt-1.1b',
      'parakeet_tdt_0.6b_v3',
      'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
      'C:\\models\\parakeet-tdt-0.6b-v3',
      'C:\\models\\parakeet-tdt-0.6b-v3\\',
      'Parakeet TDT 0.6B v3',
      'parakeet@v3',
      '  nvidia/parakeet-tdt-0.6b-v3  ',
      'parakeet',
    ]) {
      expect(isParakeetModel(modelId)).toBe(true);
      expect(
        dictionaryReachesTranscriptionModel({
          providerId: 'custom',
          endpoint: customEndpoint,
          modelId,
        }),
      ).toBe(false);
    }

    expect(
      dictionaryReachesTranscriptionModel({
        providerId: 'openrouter',
        endpoint: 'https://openrouter.ai/api/v1',
        modelId: 'whisper-1',
      }),
    ).toBe(false);
    expect(
      dictionaryReachesTranscriptionModel({
        providerId: 'custom',
        endpoint: 'https://openrouter.ai/api/v1',
        modelId: 'openai/gpt-transcribe',
      }),
    ).toBe(false);
    expect(
      dictionaryReachesTranscriptionModel({
        providerId: 'custom',
        endpoint: 'https://api.openrouter.ai/api/v1',
        modelId: 'openai/gpt-transcribe',
      }),
    ).toBe(false);
  });

  it('keeps prompts enabled for Whisper, GPT transcribe, and spoofed OpenRouter hosts', (): void => {
    for (const modelId of [
      'whisper-1',
      'gpt-4o-mini-transcribe',
      'openai/whisper-large-v3',
      'C:\\parakeet\\whisper-1',
      'parakeets-custom',
      '',
    ]) {
      expect(isParakeetModel(modelId)).toBe(false);
      expect(
        dictionaryReachesTranscriptionModel({
          providerId: 'custom',
          endpoint: customEndpoint,
          modelId,
        }),
      ).toBe(true);
    }

    for (const endpoint of [
      'https://openrouter.ai.evil.com/v1',
      'https://notopenrouter.ai/api/v1',
    ]) {
      expect(
        dictionaryReachesTranscriptionModel({
          providerId: 'custom',
          endpoint,
          modelId: 'whisper-1',
        }),
      ).toBe(true);
    }

    expect(isParakeetModel(null)).toBe(false);
    expect(isParakeetModel(undefined)).toBe(false);
  });

  it('handles malformed or empty endpoints safely without throwing', (): void => {
    const malformed = { providerId: 'custom', endpoint: 'not-a-url', modelId: 'whisper-1' };
    expect(dictionaryReachesTranscriptionModel(malformed)).toBe(true);
    expect(dictionaryPromptLimit(malformed)).toBe(WHISPER_PROMPT_CHARS);
    expect(dictionaryPromptLength(malformed)('привіт')).toBe(6);
  });
});

describe('isUnsupportedPromptError', () => {
  it('stays in exact lockstep with Swift ProviderRequestTransport.swift', (): void => {
    const swiftPath = path.resolve(
      __dirname,
      '../../../modules/background-uploader/ios/ProviderRequestTransport.swift',
    );
    const swiftSource = fs.readFileSync(swiftPath, 'utf8');
    const match = swiftSource.match(/let pattern =\s*#"(.+)"#/);
    expect(match?.[1]).toBe(UNSUPPORTED_PROMPT_ERROR_RE.source);
  });

  it('matches explicit 400/422 prompt rejections only', (): void => {
    for (const [status, body] of [
      [
        400,
        '{"error":{"message":"Parakeet TDT does not take a text prompt or hotwords.","type":"BadRequestError","code":400}}',
      ],
      [400, '{"error":{"message":"prompt is not supported by this model"}}'],
      [400, "Unsupported parameter: 'prompt'"],
      [400, 'Unsupported parameters: prompt'],
      [400, "Unknown parameter: 'prompt'"],
      [400, 'Unknown fields: prompt'],
      [400, "Unknown form field 'prompt'"],
      [400, "got an unexpected keyword argument 'prompt'"],
      [400, 'Unrecognized request argument supplied: prompt'],
      [400, '{\n  "error": "unsupported parameter",\n  "param": "prompt"\n}'],
      [400, '{"error":{"code":"unsupported_parameter","param":"prompt"}}'],
      [400, '{"error":"unknown_field","field":"prompt"}'],
      [400, 'Unsupported parameter for nvidia/parakeet-tdt-0.6b-v3: prompt'],
      [400, "Parakeet TDT doesn't support prompt"],
      [400, 'Parakeet models do not support prompt'],
      [400, 'Parakeet does not allow a text prompt'],
      [400, 'prompt is not a supported parameter'],
      [400, 'UNSUPPORTED PARAMETER: PROMPT'],
      [400, 'prompts are not supported'],
      [400, "prompt isn't supported by this model"],
      [400, 'This model does not support prompts'],
      [400, 'Unsupported prompt'],
      [400, 'Unsupported: prompt'],
      [400, 'prompt is unknown'],
      [400, "'prompt' is an invalid keyword argument for transcribe()"],
      [400, "Additional properties are not allowed ('prompt' was unexpected)"],
      [400, 'unexpected multipart field prompt'],
      [400, 'Unsupported transcription parameter: prompt'],
      [400, 'unsupported option: prompt'],
      [400, 'Unknown name "prompt": Cannot find field.'],
      [400, "Unexpected fields in the request: {'prompt'}"],
      [422, '{"detail":"unexpected field prompt"}'],
      [422, '{"detail":"Unexpected field: body.prompt"}'],
      [422, '{"detail":"extra_forbidden: body.prompt"}'],
      [422, 'Extra inputs are not permitted: prompt'],
      [
        422,
        '{"detail":[{"type":"extra_forbidden","loc":["body","prompt"],"msg":"Extra inputs are not permitted"}]}',
      ],
      [
        422,
        '{"detail":[{"loc":["body","prompt"],"msg":"extra fields not permitted","type":"value_error.extra"}]}',
      ],
      [
        422,
        '{"detail":[{"type":"value_error.extra","msg":"extra fields not permitted","loc":["body","prompt"]}]}',
      ],
    ] as const) {
      expect(isUnsupportedPromptError(status, body)).toBe(true);
    }

    for (const [status, body] of [
      [200, 'Parakeet TDT does not take a text prompt or hotwords.'],
      [401, 'Parakeet TDT does not take a text prompt or hotwords.'],
      [404, 'Parakeet TDT does not take a text prompt or hotwords.'],
      [429, 'Parakeet TDT does not take a text prompt or hotwords.'],
      [500, 'Parakeet TDT does not take a text prompt or hotwords.'],
      [400, 'Invalid audio file'],
      [400, 'Model not found'],
      [400, 'Prompt must be less than 896 characters'],
      [400, "Invalid parameter 'prompt': exceeds maximum length of 896 characters"],
      [400, 'prompt: invalid input (must be valid UTF-8)'],
      [400, '{"error":"Unknown model","field":"prompt"}'],
      [400, 'unknown field `foo`, expected one of `file`, `model`, `prompt`'],
      [400, "Unknown parameter 'foo', allowed: file, model, prompt"],
      [400, 'prompt is optional, model is not supported'],
      [400, '{"param":"prompt","error":"model not supported"}'],
      [400, 'This endpoint does not support streaming when prompt is set'],
      [400, 'Model does not accept mp3 audio with prompt'],
      [400, 'Invalid key for prompt service'],
      [400, 'Unsupported audio format; prompt was ignored.'],
      [400, 'Unsupported language for prompt decoding'],
      [400, 'unknown error while processing prompt'],
      [400, 'prompt caused an unknown error'],
      [400, 'prompt: unknown error'],
      [400, 'prompt: unexpected end of input'],
      [400, 'prompt parsing hit unexpected end of input'],
      [400, 'Invalid parameter: language. The prompt is optional.'],
      [400, ''],
    ] as const) {
      expect(isUnsupportedPromptError(status, body)).toBe(false);
    }
  });
});
