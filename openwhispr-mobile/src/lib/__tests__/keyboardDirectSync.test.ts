import { DEFAULT_TRANSLATE_PROMPT } from '@/config/prompts/registry';
import { buildComposerSystemPrompt } from '@/services/agent/composerPrompt';
import { buildProviderPrompt } from '@/services/reasoning/buildProviderPrompt';
import * as fs from 'fs';
import * as path from 'path';
import {
  buildKeyboardDirectConfig,
  startKeyboardDirectSync,
  type KeyboardDirectInputs,
} from '@/lib/keyboardDirectSync';
import type { KeyboardCalendarContext } from '@/services/agent/composerContext';
import type { KeyboardTone } from '@/types';

// The pure rule and the sync loop are tested here; gathering from the stores is glue the
// device checklist covers.
jest.mock('@/lib/keyboardDirectInputs', () => ({ gatherKeyboardDirectInputs: jest.fn() }));
jest.mock('@/lib/keyboardOpenAICredentialSync', () => ({ startKeyboardOpenAIKeySync: jest.fn() }));
jest.mock('react-native', () => ({
  Platform: require('./reactNativePlatformMock').mockIosPlatform,
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: { setItem: jest.fn(() => true) },
  APP_GROUP_KEYS: { KEYBOARD_DIRECT_CONFIG: 'keyboard_direct_config' },
}));

function inputs(overrides: Partial<KeyboardDirectInputs> = {}): KeyboardDirectInputs {
  return {
    settingEnabled: true,
    pauseOtherAudio: false,
    userId: 'u1',
    hasSessionCookie: true,
    route: { provider: 'cloud', cleanupMode: 'openwhispr', cleanupUnavailable: false },
    cleanupEnabled: true,
    customCleanupPrompt: false,
    cloudTranscriptionAllowed: true,
    overWordLimit: false,
    apiBaseUrl: 'https://api.openwhispr.com',
    appVersion: '1.2.6',
    language: 'en',
    toneApplies: true,
    dictionary: {
      personal: ['Kubernetes', 'my email'],
      shared: ['Gizmo'],
      prompt: 'Kubernetes, Gizmo',
    },
    snippets: [{ trigger: 'my email', replacement: 'a@b.co' }],
    localEngine: null,
    localLanguageHint: null,
    translationApplies: false,
    assistant: {
      onCloud: false,
      dictionary: { personal: [], shared: [] },
      language: null,
      usesCalendar: false,
    },
    ...overrides,
  };
}

describe('buildKeyboardDirectConfig', () => {
  const openAIRoute = {
    provider: 'byok' as const,
    cleanupMode: 'providers' as const,
    cleanupUnavailable: false,
    openAI: { model: 'gpt-4o-transcribe', cleanupModel: 'gpt-5-mini', policyAllows: true },
  };
  const openAIInputs = (overrides: Partial<KeyboardDirectInputs> = {}) =>
    inputs({ route: openAIRoute, supportsDirectOpenAI: true, openAIOwner: 'u1', ...overrides });

  it('allows OpenAI BYOK without an OpenWhispr account or plan, without Cloud routes', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        route: openAIRoute,
        supportsDirectOpenAI: true,
        userId: null,
        openAIOwner: 'device:keyboard-openai',
        hasSessionCookie: false,
        overWordLimit: true,
        translationApplies: true,
        assistant: {
          onCloud: true,
          dictionary: { personal: [], shared: [] },
          language: null,
          usesCalendar: false,
        },
      }),
    );
    expect(config).toMatchObject({
      enabled: true,
      engine: 'openai',
      userId: 'device:keyboard-openai',
      openAI: { model: 'gpt-4o-transcribe', cleanup: { model: 'gpt-5-mini' } },
      translation: { enabled: false },
      assistant: null,
      cleanup: { enabled: false },
    });
    expect(config.openAI?.cleanup?.prompt).toContain('Kubernetes');
    expect(JSON.stringify(config)).not.toContain('apiKey');
  });

  it('keeps handoff on old native builds or non-OpenAI cleanup selections', () => {
    expect(buildKeyboardDirectConfig(inputs({ route: openAIRoute })).enabled).toBe(false);
    const unsupported = { ...openAIRoute, openAI: { ...openAIRoute.openAI, cleanupModel: null } };
    expect(
      buildKeyboardDirectConfig(inputs({ route: unsupported, supportsDirectOpenAI: true })).enabled,
    ).toBe(false);
    expect(
      buildKeyboardDirectConfig(openAIInputs({ route: unsupported, cleanupEnabled: false })).openAI,
    ).toEqual({ model: 'gpt-4o-transcribe', cleanup: null });
    expect(
      buildKeyboardDirectConfig(
        inputs({ route: openAIRoute, supportsDirectOpenAI: true, settingEnabled: false }),
      ).enabled,
    ).toBe(false);
  });

  it('hands off when the organization refuses the route or nobody is signed in', () => {
    const blocked = { ...openAIRoute, openAI: { ...openAIRoute.openAI, policyAllows: false } };
    expect(buildKeyboardDirectConfig(openAIInputs({ route: blocked }))).toMatchObject({
      enabled: false,
      disabledReason: 'policy',
      userId: null,
    });
    const nobody = buildKeyboardDirectConfig(openAIInputs({ openAIOwner: null, userId: null }));
    expect(nobody).toMatchObject({ enabled: false, disabledReason: 'signed_out' });
    expect(nobody.openAI).toBeUndefined();
  });

  it('leaves cleanup to Apple Intelligence when that is the cleanup route', () => {
    const config = buildKeyboardDirectConfig(
      openAIInputs({
        route: {
          ...openAIRoute,
          cleanupMode: 'local',
          openAI: { ...openAIRoute.openAI, cleanupModel: null },
        },
        supportsAppleCleanup: true,
        appleIntelligenceEnabled: true,
      }),
    );
    expect(config.openAI).toEqual({ model: 'gpt-4o-transcribe', cleanup: null });
    expect(config.appleCleanup).toMatchObject({ required: true });
  });

  it.each([
    ['gpt-5-mini', undefined],
    ['a-model-outside-the-catalog', 0],
  ])('asks %s for cleanup with the temperature the app would', (cleanupModel, temperature) => {
    const route = { ...openAIRoute, openAI: { ...openAIRoute.openAI, cleanupModel } };
    expect(buildKeyboardDirectConfig(openAIInputs({ route })).openAI?.cleanup?.temperature).toBe(
      temperature,
    );
  });

  // The keyboard puts a tone's sentence after the prompt (`OpenAICleanup.instructions` in
  // DirectDictationConfig.swift), which must read as the prompt the app would send.
  it.each([
    [undefined, true],
    ['Write like {{agentName}}.', true],
    [undefined, false],
    ['Write like {{agentName}}.', false],
  ])('sends the parts of the app’s prompt (custom: %s, tones: %s)', (customPrompt, toneApplies) => {
    const cleanup = buildKeyboardDirectConfig(
      openAIInputs({
        customCleanupPrompt: Boolean(customPrompt),
        customCleanupPromptText: customPrompt,
        cleanupAgentName: 'Nova',
        cleanupLanguage: 'de',
        toneApplies,
      }),
    ).openAI!.cleanup!;
    const expected = (tone: KeyboardTone, fromStyleRule: boolean) =>
      buildProviderPrompt({
        text: '',
        language: 'de',
        customDictionary: ['Kubernetes', 'my email'],
        sharedDictionary: ['Gizmo'],
        customPrompt,
        agentName: 'Nova',
        tone: toneApplies ? tone : 'default',
        fromStyleRule: toneApplies && fromStyleRule,
      }).systemPrompt;

    for (const tone of ['default', 'formal', 'casual', 'very_casual', 'excited'] as const) {
      const sentence = cleanup.tones[tone];
      const withTone = (prompt: string) => (sentence ? `${prompt}\n\n${sentence}` : prompt);
      expect(cleanup.presetPrompt ? cleanup.prompt : withTone(cleanup.prompt)).toBe(
        expected(tone, false),
      );
      expect(sentence ? withTone(cleanup.presetPrompt ?? cleanup.prompt) : cleanup.prompt).toBe(
        expected(tone, true),
      );
    }
  });

  it('carries the pause-audio choice only while the path is on', () => {
    expect(buildKeyboardDirectConfig(inputs({ pauseOtherAudio: true })).pauseOtherAudio).toBe(true);
    expect(
      buildKeyboardDirectConfig(inputs({ pauseOtherAudio: true, settingEnabled: false }))
        .pauseOtherAudio,
    ).toBe(false);
    expect(
      buildKeyboardDirectConfig(inputs({ pauseOtherAudio: true, userId: null })).pauseOtherAudio,
    ).toBe(false);
    expect(
      buildKeyboardDirectConfig(
        inputs({
          pauseOtherAudio: true,
          route: { provider: 'local', cleanupMode: 'local', cleanupUnavailable: false },
          localEngine: { engine: 'parakeet', version: 'v2' },
          hasSessionCookie: false,
        }),
      ).pauseOtherAudio,
    ).toBe(true);
  });

  it('enables the path when every condition holds', () => {
    expect(buildKeyboardDirectConfig(inputs())).toEqual({
      version: 2,
      enabled: true,
      disabledReason: null,
      engine: 'cloud',
      local: null,
      userId: 'u1',
      apiBaseUrl: 'https://api.openwhispr.com',
      appVersion: '1.2.6',
      language: 'en',
      cleanup: { enabled: true, language: 'en', toneApplies: true },
      appleCleanup: null,
      dictionary: {
        personal: ['Kubernetes', 'my email'],
        shared: ['Gizmo'],
        prompt: 'Kubernetes, Gizmo',
      },
      snippets: [{ trigger: 'my email', replacement: 'a@b.co' }],
      translation: { enabled: false, prompt: '' },
      assistant: null,
      pauseOtherAudio: false,
    });
  });

  describe('assistant', () => {
    const onCloud = {
      onCloud: true,
      dictionary: { personal: ['Kubernetes'], shared: ['Gizmo'] },
      language: 'en',
      usesCalendar: false,
    };

    // The keyboard joins the parts as DirectAssistant.swift does; the result must be the prompt
    // the app's composer would send for the same field.
    function assemble(
      parts: {
        prefix: string;
        rewritePrefix?: string;
        suffix: string;
        tones: Record<string, string>;
        rewriteTones?: Record<string, string>;
      },
      tone: string,
      blocks: string[],
      isRewrite = false,
    ): string {
      const prefix = isRewrite ? (parts.rewritePrefix ?? parts.prefix) : parts.prefix;
      const toneSentence = isRewrite
        ? (parts.rewriteTones?.[tone] ?? parts.tones[tone] ?? '')
        : (parts.tones[tone] ?? '');
      return [prefix, ...blocks, toneSentence, parts.suffix]
        .filter((part) => part !== '')
        .join('\n\n');
    }

    it('carries the composer prompt parts when the assistant runs on Cloud', () => {
      const { assistant } = buildKeyboardDirectConfig(inputs({ assistant: onCloud }));
      expect(assistant).not.toBeNull();
      expect(assistant!.prompt.tones).not.toHaveProperty('default');
      expect(assistant!.prompt.rewriteTones).not.toHaveProperty('default');
      const options = {
        customDictionary: ['Kubernetes'],
        sharedDictionary: ['Gizmo'],
        language: 'en',
      };
      expect(assemble(assistant!.prompt, 'default', [])).toBe(buildComposerSystemPrompt(options));
      for (const tone of ['formal', 'casual', 'very_casual', 'excited'] as const) {
        expect(assemble(assistant!.prompt, tone, [])).toBe(
          buildComposerSystemPrompt({ ...options, tone }),
        );
      }
      for (const tone of ['default', 'formal', 'casual', 'very_casual', 'excited'] as const) {
        expect(
          assemble(
            assistant!.prompt,
            tone,
            [
              'REWRITE TARGET:\nThe text inside <selected_text> is selected in the field — your output replaces it in full. Apply the instruction to the entire selected text from start to finish without summarizing or omitting any sentences or paragraphs unless explicitly asked, and preserve paragraph breaks unless the instruction asks to change them.\n\n<selected_text>\nOld draft\n</selected_text>',
              "FIELD CONTEXT:\nThe following is text near the cursor — match its tone and thread, don't repeat it.\nBefore cursor: Hi Sam\nAfter cursor: Thanks",
            ],
            true,
          ),
        ).toBe(
          buildComposerSystemPrompt({
            ...options,
            tone,
            selectedText: ' Old draft ',
            contextBefore: ' Hi Sam ',
            contextAfter: ' Thanks ',
          }),
        );
      }
      expect(
        assemble(
          assistant!.prompt,
          'formal',
          [
            'REWRITE TARGET:\nThe text inside <selected_text> in the user message is selected in the field — your output replaces it in full. Apply the instruction to the entire selected text from start to finish without summarizing or omitting any sentences or paragraphs unless explicitly asked, and preserve paragraph breaks unless the instruction asks to change them.',
            "FIELD CONTEXT:\nThe following is text near the cursor — match its tone and thread, don't repeat it.\nBefore cursor: Hi Sam\nAfter cursor: Thanks",
          ],
          true,
        ),
      ).toBe(
        buildComposerSystemPrompt({
          ...options,
          tone: 'formal',
          selectedText: ' Old draft ',
          selectedTextInUserMessage: true,
          contextBefore: ' Hi Sam ',
          contextAfter: ' Thanks ',
        }),
      );
      const swift = fs.readFileSync(
        path.resolve(__dirname, '../../../plugins/keyboard-extension/ios/DirectAssistant.swift'),
        'utf8',
      );
      expect(swift).toContain(
        'let location = selectedTextInUserMessage ? " in the user message" : ""',
      );
      expect(swift).toContain(
        'let block = selectedTextInUserMessage ? "" : "\\n\\n<\\(tag)>\\n\\(selectedText)\\n</\\(tag)>"',
      );
      expect(swift).toContain(
        'REWRITE TARGET:\\nThe text inside <\\(tag)>\\(location) is selected in the field — your output replaces it in full. Apply the instruction to the entire selected text from start to finish without summarizing or omitting any sentences or paragraphs unless explicitly asked, and preserve paragraph breaks unless the instruction asks to change them.\\(block)',
      );
      expect(swift).toContain(
        "The following is text near the cursor — match its tone and thread, don't repeat it.",
      );
      expect(swift).toContain('Before cursor: \\(contextBefore)');
      expect(swift).toContain('After cursor: \\(contextAfter)');
    });

    it('has no suffix without words or a language', () => {
      const { assistant } = buildKeyboardDirectConfig(
        inputs({
          assistant: {
            onCloud: true,
            dictionary: { personal: [], shared: [] },
            language: null,
            usesCalendar: false,
          },
        }),
      );
      expect(assistant?.prompt.suffix).toBe('');
      expect(assemble(assistant!.prompt, 'default', [])).toBe(buildComposerSystemPrompt({}));
    });

    it('keeps the handoff when the assistant does not run on Cloud', () => {
      expect(
        buildKeyboardDirectConfig(inputs({ assistant: { ...onCloud, onCloud: false } })).assistant,
      ).toBeNull();
    });

    it('keeps the handoff when the keyboard cannot dictate by itself', () => {
      expect(
        buildKeyboardDirectConfig(inputs({ settingEnabled: false, assistant: onCloud })).assistant,
      ).toBeNull();
      expect(
        buildKeyboardDirectConfig(inputs({ hasSessionCookie: false, assistant: onCloud }))
          .assistant,
      ).toBeNull();
    });

    it('keeps the handoff for a Local snapshot, which never reaches the network', () => {
      const config = buildKeyboardDirectConfig(
        inputs({
          route: { provider: 'local', cleanupMode: null, cleanupUnavailable: false },
          localEngine: { engine: 'parakeet', version: 'v3' } as KeyboardDirectInputs['localEngine'],
          assistant: onCloud,
        }),
      );
      expect(config.enabled).toBe(true);
      expect(config.assistant).toBeNull();
    });
  });

  it('carries the prompt when translation applies', () => {
    const config = buildKeyboardDirectConfig(inputs({ translationApplies: true }));
    expect(config.translation).toEqual({ enabled: true, prompt: DEFAULT_TRANSLATE_PROMPT });
  });

  it('carries no prompt when the direct path is off or translation does not apply', () => {
    expect(buildKeyboardDirectConfig(inputs({ translationApplies: false })).translation).toEqual({
      enabled: false,
      prompt: '',
    });
    expect(
      buildKeyboardDirectConfig(inputs({ settingEnabled: false, translationApplies: true }))
        .translation,
    ).toEqual({ enabled: false, prompt: '' });
  });

  it('never translates on OpenWhispr Cloud for a route whose AI runs elsewhere', () => {
    // Cleanup off keeps the path on whatever cleanup is routed to, but the keyboard can only
    // translate through /api/reason.
    const config = buildKeyboardDirectConfig(
      inputs({
        cleanupEnabled: false,
        translationApplies: true,
        route: { provider: 'cloud', cleanupMode: 'local', cleanupUnavailable: false },
      }),
    );
    expect(config.enabled).toBe(true);
    expect(config.translation).toEqual({ enabled: false, prompt: '' });
  });

  it.each<[string, Partial<KeyboardDirectInputs>]>([
    ['setting_off', { settingEnabled: false }],
    ['signed_out', { userId: null }],
    ['signed_out', { hasSessionCookie: false }],
    ['not_cloud', { route: null }],
    [
      'not_cloud',
      { route: { provider: 'byok', cleanupMode: 'openwhispr', cleanupUnavailable: false } },
    ],
    [
      'not_cloud',
      { route: { provider: 'cloud', cleanupMode: 'local', cleanupUnavailable: false } },
    ],
    [
      'not_cloud',
      { route: { provider: 'cloud', cleanupMode: 'providers', cleanupUnavailable: false } },
    ],
    [
      'not_cloud',
      { route: { provider: 'cloud', cleanupMode: 'openwhispr', cleanupUnavailable: true } },
    ],
    ['custom_prompt', { customCleanupPrompt: true }],
    ['policy', { cloudTranscriptionAllowed: false }],
    ['word_limit', { overWordLimit: true }],
  ])('disables with %s', (reason, overrides) => {
    const config = buildKeyboardDirectConfig(inputs(overrides));
    expect(config.enabled).toBe(false);
    expect(config.disabledReason).toBe(reason);
  });

  it('reports the first failing condition in order', () => {
    expect(
      buildKeyboardDirectConfig(inputs({ settingEnabled: false, userId: null })).disabledReason,
    ).toBe('setting_off');
    expect(
      buildKeyboardDirectConfig(
        inputs({ route: null, customCleanupPrompt: true, overWordLimit: true }),
      ).disabledReason,
    ).toBe('not_cloud');
    expect(
      buildKeyboardDirectConfig(
        inputs({ customCleanupPrompt: true, cloudTranscriptionAllowed: false }),
      ).disabledReason,
    ).toBe('custom_prompt');
  });

  it('keeps Cloud dictation with cleanup off eligible, whatever cleanup is routed to', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        cleanupEnabled: false,
        customCleanupPrompt: true,
        route: { provider: 'cloud', cleanupMode: 'local', cleanupUnavailable: true },
      }),
    );
    expect(config.enabled).toBe(true);
    expect(config.cleanup).toEqual({ enabled: false, language: 'en', toneApplies: true });
  });

  it('carries nothing personal when the path is off', () => {
    const config = buildKeyboardDirectConfig(inputs({ route: null }));
    expect(config.userId).toBeNull();
    expect(config.dictionary).toEqual({ personal: [], shared: [], prompt: '' });
    expect(config.snippets).toEqual([]);
  });

  it('sends no language when none is set', () => {
    const config = buildKeyboardDirectConfig(inputs({ language: null }));
    expect(config.language).toBeNull();
    expect(config.cleanup.language).toBeNull();
  });
});

describe('buildKeyboardDirectConfig in Local Mode', () => {
  const localRoute: KeyboardDirectInputs['route'] = {
    provider: 'local',
    cleanupMode: 'local',
    cleanupUnavailable: false,
  };

  it('local route with Parakeet v2 is enabled without a cookie', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        route: localRoute,
        localEngine: { engine: 'parakeet', version: 'v2' },
        hasSessionCookie: false,
      }),
    );
    expect(config).toMatchObject({
      version: 2,
      enabled: true,
      disabledReason: null,
      engine: 'local',
      local: { model: 'parakeet-v2', languageHint: null },
      userId: 'u1',
      snippets: [{ trigger: 'my email', replacement: 'a@b.co' }],
    });
  });

  it('model follows the language', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        route: localRoute,
        language: 'de',
        localEngine: { engine: 'parakeet', version: 'v3' },
        localLanguageHint: 'de',
      }),
    );
    expect(config.local).toEqual({ model: 'parakeet-v3', languageHint: 'de' });
  });

  it('local route with Parakeet 110M maps to parakeet-110m', () => {
    const config = buildKeyboardDirectConfig(
      inputs({ route: localRoute, localEngine: { engine: 'parakeet', version: '110m' } }),
    );
    expect(config.local).toEqual({ model: 'parakeet-110m', languageHint: null });
  });

  it('local route with Ribbon 1 maps to openwhispr-ribbon-1', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        route: localRoute,
        language: 'fr',
        localEngine: { engine: 'parakeet', version: 'ribbon-1' },
        localLanguageHint: 'fr',
        hasSessionCookie: false,
      }),
    );
    expect(config).toMatchObject({
      version: 2,
      enabled: true,
      disabledReason: null,
      engine: 'local',
      local: { model: 'openwhispr-ribbon-1', languageHint: 'fr' },
      userId: 'u1',
    });
  });

  it('never asks the keyboard to clean up a local take', () => {
    const config = buildKeyboardDirectConfig(
      inputs({ route: localRoute, localEngine: { engine: 'parakeet', version: 'v2' } }),
    );
    expect(config.cleanup).toEqual({ enabled: false, language: 'en', toneApplies: false });
  });

  it('never lets the keyboard translate a local take, even with Cloud cleanup', () => {
    // Local Mode with Cloud cleanup: translation applies to the route and cleanup runs on
    // OpenWhispr Cloud, but the keyboard sends nothing for a Local take. A selected target makes
    // the keyboard stand down, and the app translates.
    for (const route of [
      { provider: 'local', cleanupMode: 'openwhispr', cleanupUnavailable: false },
      localRoute,
    ] satisfies KeyboardDirectInputs['route'][]) {
      const config = buildKeyboardDirectConfig(
        inputs({
          route,
          translationApplies: true,
          localEngine: { engine: 'parakeet', version: 'v3' },
          hasSessionCookie: true,
        }),
      );
      expect(config.enabled).toBe(true);
      expect(config.engine).toBe('local');
      expect(config.translation).toEqual({ enabled: false, prompt: '' });
    }
  });

  it('Local mode with Whisper keeps the handoff', () => {
    const localEngine: KeyboardDirectInputs['localEngine'] = { engine: 'whisper' };
    const config = buildKeyboardDirectConfig(inputs({ route: localRoute, localEngine }));
    expect(config).toMatchObject({
      enabled: false,
      disabledReason: 'local_engine_unsupported',
      engine: 'local',
      local: null,
      userId: null,
      snippets: [],
    });
  });

  it.each<[string, KeyboardDirectInputs['localEngine']]>([
    ['nothing installed', { engine: 'none', preferred: 'parakeet-v2' }],
    ['not resolved yet', null],
  ])('Local mode with %s keeps the handoff', (_label, localEngine) => {
    const config = buildKeyboardDirectConfig(inputs({ route: localRoute, localEngine }));
    expect(config.enabled).toBe(false);
    expect(config.disabledReason).toBe('local_model_missing');
    expect(config.local).toBeNull();
  });

  it('a guest in Local mode keeps the handoff', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        route: localRoute,
        userId: null,
        localEngine: { engine: 'parakeet', version: 'v2' },
      }),
    );
    expect(config.disabledReason).toBe('signed_out');
    expect(config.local).toBeNull();
  });

  it('the setting still comes first', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        route: localRoute,
        settingEnabled: false,
        localEngine: { engine: 'parakeet', version: 'v2' },
      }),
    );
    expect(config.disabledReason).toBe('setting_off');
  });

  it('local ignores word limits and transcription policy', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        route: localRoute,
        overWordLimit: true,
        cloudTranscriptionAllowed: false,
        localEngine: { engine: 'parakeet', version: 'v2' },
      }),
    );
    expect(config.enabled).toBe(true);
  });

  it('local keeps the handoff for a custom cleanup prompt that would apply', () => {
    const local = {
      route: localRoute,
      localEngine: { engine: 'parakeet', version: 'v2' },
    } as const;
    expect(
      buildKeyboardDirectConfig(inputs({ ...local, customCleanupPrompt: true })),
    ).toMatchObject({
      enabled: false,
      disabledReason: 'custom_prompt',
      local: null,
    });
    const cleanupOff = buildKeyboardDirectConfig(
      inputs({ ...local, customCleanupPrompt: true, cleanupEnabled: false }),
    );
    expect(cleanupOff).toMatchObject({ enabled: true, disabledReason: null });
  });

  it('BYOK keeps the handoff', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        route: { provider: 'byok', cleanupMode: 'providers', cleanupUnavailable: false },
        localEngine: { engine: 'parakeet', version: 'v2' },
      }),
    );
    expect(config).toMatchObject({ disabledReason: 'not_cloud', engine: 'cloud', local: null });
  });
});

describe('Apple Intelligence cleanup in the keyboard', () => {
  const localRoute: KeyboardDirectInputs['route'] = {
    provider: 'local',
    cleanupMode: 'local',
    cleanupUnavailable: false,
  };
  const cloudLocalCleanupRoute: KeyboardDirectInputs['route'] = {
    provider: 'cloud',
    cleanupMode: 'local',
    cleanupUnavailable: false,
  };

  it('emits optional appleCleanup for Local Mode default prompt even on older native builds', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        route: localRoute,
        localEngine: { engine: 'parakeet', version: 'ribbon-1' },
        hasSessionCookie: false,
        appleIntelligenceEnabled: true,
        supportsAppleCleanup: false,
        toneApplies: false,
      }),
    );
    expect(config.enabled).toBe(true);
    expect(config.cleanup.enabled).toBe(false);
    expect(config.appleCleanup).not.toBeNull();
    expect(config.appleCleanup?.required).toBe(false);
    expect(config.appleCleanup?.tones).toBeUndefined();
    expect(config.appleCleanup?.instructions).toBe(
      buildProviderPrompt({
        text: '',
        language: 'en',
        customDictionary: ['Kubernetes', 'my email'],
        sharedDictionary: ['Gizmo'],
      }).systemPrompt,
    );
  });

  it('omits appleCleanup when Apple Intelligence is disabled in settings', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        route: localRoute,
        localEngine: { engine: 'parakeet', version: 'ribbon-1' },
        hasSessionCookie: false,
        appleIntelligenceEnabled: false,
        supportsAppleCleanup: true,
      }),
    );
    expect(config.enabled).toBe(true);
    expect(config.appleCleanup).toBeNull();
  });

  it('gates Local Mode custom prompt on native Apple cleanup support', () => {
    const enabled = buildKeyboardDirectConfig(
      inputs({
        route: localRoute,
        localEngine: { engine: 'parakeet', version: 'ribbon-1' },
        hasSessionCookie: false,
        customCleanupPrompt: true,
        customCleanupPromptText: 'Format as bullets for {{agentName}}.',
        cleanupAgentName: 'Whispr',
        appleIntelligenceEnabled: true,
        supportsAppleCleanup: true,
      }),
    );
    expect(enabled.enabled).toBe(true);
    expect(enabled.appleCleanup).toMatchObject({ required: true, customPrompt: true });
    expect(enabled.appleCleanup?.instructions).toContain('Format as bullets for Whispr.');
    expect(enabled.appleCleanup?.tones).toBeUndefined();

    const oldBinary = buildKeyboardDirectConfig(
      inputs({
        route: localRoute,
        localEngine: { engine: 'parakeet', version: 'ribbon-1' },
        hasSessionCookie: false,
        customCleanupPrompt: true,
        customCleanupPromptText: 'Format as bullets.',
        appleIntelligenceEnabled: true,
        supportsAppleCleanup: false,
      }),
    );
    expect(oldBinary.enabled).toBe(false);
    expect(oldBinary.disabledReason).toBe('custom_prompt');
    expect(oldBinary.appleCleanup).toBeNull();

    const emptyCustomPrompt = buildKeyboardDirectConfig(
      inputs({
        route: localRoute,
        localEngine: { engine: 'parakeet', version: 'ribbon-1' },
        hasSessionCookie: false,
        customCleanupPrompt: true,
        customCleanupPromptText: '   ',
        appleIntelligenceEnabled: true,
        supportsAppleCleanup: true,
      }),
    );
    expect(emptyCustomPrompt.enabled).toBe(false);
    expect(emptyCustomPrompt.disabledReason).toBe('custom_prompt');
    expect(emptyCustomPrompt.appleCleanup).toBeNull();
  });

  it('enables Cloud speech + On-Device cleanup without tones (matching main app) and disables server cleanup', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        route: cloudLocalCleanupRoute,
        appleIntelligenceEnabled: true,
        supportsAppleCleanup: true,
        toneApplies: true,
      }),
    );
    expect(config.enabled).toBe(true);
    expect(config.engine).toBe('cloud');
    expect(config.cleanup).toEqual({ enabled: false, language: 'en', toneApplies: false });
    expect(config.appleCleanup?.required).toBe(true);
    expect(config.appleCleanup?.tones).toBeUndefined();
    expect(config.appleCleanup?.instructions).toBe(
      buildProviderPrompt({
        text: '',
        language: 'en',
        customDictionary: ['Kubernetes', 'my email'],
        sharedDictionary: ['Gizmo'],
      }).systemPrompt,
    );
  });

  it('preserves regional cleanupLanguage instructions (e.g. zh-TW, en-GB) in appleCleanup', () => {
    const zhTw = buildKeyboardDirectConfig(
      inputs({
        route: localRoute,
        localEngine: { engine: 'parakeet', version: 'ribbon-1' },
        language: 'zh',
        cleanupLanguage: 'zh-TW',
        appleIntelligenceEnabled: true,
        supportsAppleCleanup: true,
      }),
    );
    expect(zhTw.appleCleanup?.instructions).toBe(
      buildProviderPrompt({
        text: '',
        language: 'zh-TW',
        customDictionary: ['Kubernetes', 'my email'],
        sharedDictionary: ['Gizmo'],
      }).systemPrompt,
    );
    expect(zhTw.appleCleanup?.instructions).toContain('繁體中文');

    const enGb = buildKeyboardDirectConfig(
      inputs({
        route: localRoute,
        localEngine: { engine: 'parakeet', version: 'ribbon-1' },
        language: 'en',
        cleanupLanguage: 'en-GB',
        appleIntelligenceEnabled: true,
        supportsAppleCleanup: true,
      }),
    );
    expect(enGb.appleCleanup?.instructions).toBe(
      buildProviderPrompt({
        text: '',
        language: 'en-GB',
        customDictionary: ['Kubernetes', 'my email'],
        sharedDictionary: ['Gizmo'],
      }).systemPrompt,
    );
  });

  it('never enables Cloud server cleanup when a custom prompt expands to empty on a local cleanup route', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        route: cloudLocalCleanupRoute,
        customCleanupPrompt: true,
        customCleanupPromptText: '{{agentName}}',
        cleanupAgentName: '',
        appleIntelligenceEnabled: true,
        supportsAppleCleanup: true,
      }),
    );
    expect(config.enabled).toBe(false);
    expect(config.disabledReason).toBe('not_cloud');
    expect(config.cleanup.enabled).toBe(false);
    expect(config.appleCleanup).toBeNull();
  });

  it('supports Cloud speech + On-Device cleanup with a custom prompt and omits tones', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        route: cloudLocalCleanupRoute,
        customCleanupPrompt: true,
        customCleanupPromptText: 'Fix grammar only.',
        appleIntelligenceEnabled: true,
        supportsAppleCleanup: true,
        toneApplies: true,
      }),
    );
    expect(config.enabled).toBe(true);
    expect(config.cleanup.enabled).toBe(false);
    expect(config.appleCleanup?.required).toBe(true);
    expect(config.appleCleanup?.customPrompt).toBe(true);
    expect(config.appleCleanup?.instructions).toContain('Fix grammar only.');
    expect(config.appleCleanup?.tones).toBeUndefined();
  });

  it('keeps Cloud speech + On-Device cleanup off without native support, when disabled, or for translation', () => {
    const noNative = buildKeyboardDirectConfig(
      inputs({
        route: cloudLocalCleanupRoute,
        appleIntelligenceEnabled: true,
        supportsAppleCleanup: false,
      }),
    );
    expect(noNative.enabled).toBe(false);
    expect(noNative.disabledReason).toBe('not_cloud');
    expect(noNative.appleCleanup).toBeNull();

    const aiOff = buildKeyboardDirectConfig(
      inputs({
        route: cloudLocalCleanupRoute,
        appleIntelligenceEnabled: false,
        supportsAppleCleanup: true,
      }),
    );
    expect(aiOff.enabled).toBe(false);
    expect(aiOff.disabledReason).toBe('not_cloud');
    expect(aiOff.appleCleanup).toBeNull();

    const translating = buildKeyboardDirectConfig(
      inputs({
        route: cloudLocalCleanupRoute,
        appleIntelligenceEnabled: true,
        supportsAppleCleanup: true,
        translationApplies: true,
      }),
    );
    expect(translating.enabled).toBe(true);
    expect(translating.translation).toEqual({ enabled: false, prompt: '' });
  });

  it('carries no appleCleanup instructions when the snapshot is disabled', () => {
    const config = buildKeyboardDirectConfig(
      inputs({
        settingEnabled: false,
        route: localRoute,
        localEngine: { engine: 'parakeet', version: 'ribbon-1' },
        appleIntelligenceEnabled: true,
        supportsAppleCleanup: true,
      }),
    );
    expect(config.enabled).toBe(false);
    expect(config.appleCleanup).toBeNull();
  });
});

describe('startKeyboardDirectSync', () => {
  function harness(initial: KeyboardDirectInputs) {
    let current = initial;
    const listeners: (() => void)[] = [];
    const written: string[] = [];
    const contexts: (string | null)[] = [];
    const calendar = { current: null as KeyboardCalendarContext | null, reads: 0 };
    const keyOwners: (string | null)[] = [];
    const stop = startKeyboardDirectSync({
      readCalendar: () => {
        calendar.reads += 1;
        return calendar.current;
      },
      writeContext: (json) => {
        contexts.push(json);
        return true;
      },
      gather: () => current,
      subscribe: (listener) => {
        listeners.push(listener);
        return () => listeners.splice(listeners.indexOf(listener), 1);
      },
      write: (json) => {
        written.push(json);
        return true;
      },
      startOpenAIKeySync: () => ({ share: (owner) => keyOwners.push(owner), stop: () => {} }),
    });
    return {
      written,
      keyOwners,
      contexts,
      calendar,
      stop,
      change(next: Partial<KeyboardDirectInputs>) {
        current = { ...current, ...next };
        listeners.forEach((listener) => listener());
      },
    };
  }

  it('writes the snapshot on start', () => {
    const sync = harness(inputs());
    expect(sync.written).toHaveLength(1);
    expect(JSON.parse(sync.written[0])).toMatchObject({ version: 2, enabled: true, userId: 'u1' });
    sync.stop();
  });

  it('rewrites when the setting flips', () => {
    const sync = harness(inputs());
    sync.change({ settingEnabled: false });
    expect(sync.written).toHaveLength(2);
    expect(JSON.parse(sync.written[1])).toMatchObject({
      enabled: false,
      disabledReason: 'setting_off',
    });
    sync.stop();
  });

  it('rewrites when only pauseOtherAudio flips', () => {
    const sync = harness(inputs());
    sync.change({ pauseOtherAudio: true });
    expect(sync.written).toHaveLength(2);
    expect(JSON.parse(sync.written[1])).toMatchObject({
      enabled: true,
      pauseOtherAudio: true,
    });
    sync.change({ pauseOtherAudio: false });
    expect(sync.written).toHaveLength(3);
    expect(JSON.parse(sync.written[2])).toMatchObject({
      enabled: true,
      pauseOtherAudio: false,
    });
    sync.stop();
  });

  it('shares the OpenAI key only while the snapshot sends to OpenAI', () => {
    const route = {
      provider: 'byok' as const,
      cleanupMode: 'providers' as const,
      cleanupUnavailable: false,
      openAI: { model: 'gpt-4o-transcribe', cleanupModel: 'gpt-5-mini', policyAllows: true },
    };
    const sync = harness(inputs({ route, supportsDirectOpenAI: true, openAIOwner: undefined }));
    // The last launch's snapshot and key stay until sign-in is restored.
    expect(sync.written).toEqual([]);
    expect(sync.keyOwners).toEqual([]);

    sync.change({ openAIOwner: 'u1' });
    sync.change({ route: { ...route, openAI: { ...route.openAI, policyAllows: false } } });
    sync.change({ route });
    sync.change({ settingEnabled: false });
    expect(sync.keyOwners).toEqual(['u1', null, 'u1', null]);
    expect(sync.written.map((json) => JSON.parse(json).disabledReason)).toEqual([
      null,
      'policy',
      null,
      'setting_off',
    ]);
    sync.stop();
  });

  it('keeps the previous launch OpenAI + Apple Intelligence snapshot and key until auth and readiness resolve', () => {
    const route = {
      provider: 'byok' as const,
      cleanupMode: 'local' as const,
      cleanupUnavailable: false,
      openAI: { model: 'gpt-4o-transcribe', cleanupModel: null, policyAllows: true },
    };
    const sync = harness(
      inputs({
        route,
        supportsDirectOpenAI: true,
        supportsAppleCleanup: true,
        appleIntelligenceEnabled: false,
        openAIAppleReadinessPending: true,
        openAIOwner: undefined,
      }),
    );
    // Neither auth nor Apple Intelligence readiness has resolved yet: preserve previous launch state.
    expect(sync.written).toEqual([]);
    expect(sync.keyOwners).toEqual([]);

    // Readiness resolves ready while auth is still loading: still wait for auth.
    sync.change({ appleIntelligenceEnabled: true, openAIAppleReadinessPending: false });
    expect(sync.written).toEqual([]);
    expect(sync.keyOwners).toEqual([]);

    // Auth finishes: now write the enabled snapshot and share the key.
    sync.change({ openAIOwner: 'u1' });
    expect(sync.written).toHaveLength(1);
    expect(JSON.parse(sync.written[0])).toMatchObject({ enabled: true, engine: 'openai' });
    expect(sync.keyOwners).toEqual(['u1']);
    sync.stop();

    // If auth was already ready on launch, wait for the first readiness probe, then withdraw on unavailable.
    const unsupported = harness(
      inputs({
        route,
        supportsDirectOpenAI: true,
        supportsAppleCleanup: true,
        appleIntelligenceEnabled: false,
        openAIAppleReadinessPending: true,
        openAIOwner: 'u1',
      }),
    );
    expect(unsupported.written).toEqual([]);
    expect(unsupported.keyOwners).toEqual([]);
    unsupported.change({ appleIntelligenceEnabled: false, openAIAppleReadinessPending: false });
    expect(unsupported.written).toHaveLength(1);
    expect(JSON.parse(unsupported.written[0])).toMatchObject({ enabled: false });
    expect(unsupported.keyOwners).toEqual([null]);
    unsupported.stop();
  });

  it('preserves the previous launch snapshot for Local Ribbon 1 + BYOK cleanup until auth and local engine resolve', () => {
    const ribbonWithByokCleanup = {
      provider: 'local' as const,
      cleanupMode: 'providers' as const,
      cleanupUnavailable: false,
    };
    const sync = harness(
      inputs({
        route: ribbonWithByokCleanup,
        userId: null,
        authInitialized: false,
        localEngine: null,
        localEnginePending: true,
      }),
    );
    // Neither auth nor local model availability has resolved yet: do not clobber App Group snapshot.
    expect(sync.written).toEqual([]);

    // Auth resolves first while local availability is still pending: still wait.
    sync.change({ userId: 'u1', authInitialized: true });
    expect(sync.written).toEqual([]);

    // Local availability resolves with Ribbon 1: write the enabled snapshot once.
    sync.change({
      localEngine: { engine: 'parakeet', version: 'ribbon-1' },
      localEnginePending: false,
    });
    expect(sync.written).toHaveLength(1);
    expect(JSON.parse(sync.written[0])).toMatchObject({
      enabled: true,
      engine: 'local',
      local: { model: 'openwhispr-ribbon-1' },
      userId: 'u1',
    });
    sync.stop();

    // Turning the setting off writes immediately even while startup probes are still pending.
    const disabled = harness(
      inputs({
        settingEnabled: false,
        route: ribbonWithByokCleanup,
        userId: null,
        authInitialized: false,
        localEngine: null,
        localEnginePending: true,
      }),
    );
    expect(disabled.written).toHaveLength(1);
    expect(JSON.parse(disabled.written[0])).toMatchObject({
      enabled: false,
      disabledReason: 'setting_off',
    });
    disabled.stop();

    // OpenAI route with setting disabled also writes setting_off and withdraws key immediately.
    const disabledOpenAI = harness(
      inputs({
        settingEnabled: false,
        supportsDirectOpenAI: true,
        openAIOwner: undefined,
        authInitialized: false,
        route: {
          provider: 'byok',
          cleanupMode: 'providers',
          cleanupUnavailable: false,
          openAI: { model: 'gpt-4o-transcribe', cleanupModel: 'gpt-5-mini', policyAllows: true },
        },
      }),
    );
    expect(disabledOpenAI.written).toHaveLength(1);
    expect(JSON.parse(disabledOpenAI.written[0])).toMatchObject({
      enabled: false,
      disabledReason: 'setting_off',
    });
    expect(disabledOpenAI.keyOwners).toEqual([null]);
    disabledOpenAI.stop();

    // Cloud route defers while authInitialized is false, but does not wait on localEnginePending.
    const cloud = harness(
      inputs({
        userId: null,
        hasSessionCookie: false,
        authInitialized: false,
        localEnginePending: true,
      }),
    );
    expect(cloud.written).toEqual([]);
    cloud.change({ userId: 'u1', hasSessionCookie: true, authInitialized: true });
    expect(cloud.written).toHaveLength(1);
    expect(JSON.parse(cloud.written[0])).toMatchObject({
      enabled: true,
      engine: 'cloud',
      userId: 'u1',
    });
    // Subsequent updates after initial write proceed normally.
    cloud.change({ userId: null, hasSessionCookie: false });
    expect(cloud.written).toHaveLength(2);
    expect(JSON.parse(cloud.written[1])).toMatchObject({
      enabled: false,
      disabledReason: 'signed_out',
    });
    cloud.stop();

    // Local route resolves to signed_out immediately once auth settles with no user,
    // without waiting for localEnginePending.
    const signedOutLocal = harness(
      inputs({
        route: ribbonWithByokCleanup,
        userId: null,
        authInitialized: false,
        localEngine: null,
        localEnginePending: true,
      }),
    );
    expect(signedOutLocal.written).toEqual([]);
    signedOutLocal.change({ authInitialized: true });
    expect(signedOutLocal.written).toHaveLength(1);
    expect(JSON.parse(signedOutLocal.written[0])).toMatchObject({
      enabled: false,
      disabledReason: 'signed_out',
    });
    signedOutLocal.stop();

    // Local route writes local_model_missing once availability finishes with no Parakeet model.
    const missingModel = harness(
      inputs({
        route: ribbonWithByokCleanup,
        userId: 'u1',
        authInitialized: true,
        localEngine: null,
        localEnginePending: true,
      }),
    );
    expect(missingModel.written).toEqual([]);
    missingModel.change({ localEngine: null, localEnginePending: false });
    expect(missingModel.written).toHaveLength(1);
    expect(JSON.parse(missingModel.written[0])).toMatchObject({
      enabled: false,
      disabledReason: 'local_model_missing',
    });
    missingModel.stop();
  });

  it('does not rewrite an identical snapshot', () => {
    const sync = harness(inputs());
    sync.change({ appVersion: '1.2.6' });
    sync.change({});
    expect(sync.written).toHaveLength(1);
    sync.stop();
  });

  describe('calendar for the assistant', () => {
    const CALENDAR: KeyboardCalendarContext = {
      heading: 'USER CONTEXT:',
      cue: 'my calendar',
      skipCue: 'ask',
      utcOffsetMinutes: -300,
      events: [{ line: '- Standup · Thu, Dec 24 · 2:00 PM–2:30 PM', endMs: 2 }],
      until: 'Wed, Dec 30',
    };
    const assisting = {
      onCloud: true,
      dictionary: { personal: [], shared: [] },
      language: null,
      usesCalendar: true,
    };

    afterEach(() => jest.useRealTimers());

    it('is written beside the snapshot, which never carries it', () => {
      jest.useFakeTimers().setSystemTime(1_000_000);
      const sync = harness(inputs({ assistant: assisting }));
      sync.calendar.current = CALENDAR;
      sync.change({});

      expect(sync.contexts.map((json) => json && JSON.parse(json))).toEqual([
        null,
        { ...CALENDAR, userId: 'u1', atMs: 1_000_000 },
      ]);
      expect(sync.written.join()).not.toContain('Standup');
      sync.stop();
    });

    // A launch can't know what an earlier one left there.
    it('is removed on start when it may not be read, without reading it', () => {
      const sync = harness(inputs({ assistant: { ...assisting, usesCalendar: false } }));

      expect(sync.contexts).toEqual([null]);
      expect(sync.calendar.reads).toBe(0);
      sync.stop();
    });

    it.each([
      ['the switch goes off', { assistant: { ...assisting, usesCalendar: false } }],
      ['the keyboard stops running the assistant', { settingEnabled: false }],
      ['the user signs out', { userId: null }],
    ])('is removed when %s', (_label, change) => {
      const sync = harness(inputs({ assistant: assisting }));
      sync.calendar.current = CALENDAR;
      sync.change({});
      sync.calendar.reads = 0;
      sync.change(change);

      expect(sync.contexts.at(-1)).toBeNull();
      expect(sync.calendar.reads).toBe(0);
      sync.stop();
    });

    it('keeps an unchanged calendar for an hour, and rewrites one that changed', () => {
      jest.useFakeTimers().setSystemTime(5_000_000);
      const sync = harness(inputs({ assistant: assisting }));
      sync.calendar.current = CALENDAR;
      sync.change({});
      const writes = sync.contexts.length;

      jest.setSystemTime(5_000_000 + 59 * 60 * 1000);
      sync.change({});
      expect(sync.contexts).toHaveLength(writes);

      sync.calendar.current = { ...CALENDAR, events: [] };
      sync.change({});
      expect(JSON.parse(sync.contexts.at(-1)!)).toMatchObject({
        events: [],
        atMs: 5_000_000 + 59 * 60 * 1000,
      });

      jest.setSystemTime(5_000_000 + 3 * 60 * 60 * 1000);
      sync.change({});
      expect(JSON.parse(sync.contexts.at(-1)!).atMs).toBe(5_000_000 + 3 * 60 * 60 * 1000);
      sync.stop();
    });
  });

  it('stops after unsubscribe', () => {
    const sync = harness(inputs());
    sync.stop();
    sync.change({ settingEnabled: false });
    expect(sync.written).toHaveLength(1);
  });
});
