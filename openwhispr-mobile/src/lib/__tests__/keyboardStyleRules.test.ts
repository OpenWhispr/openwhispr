import { readFileSync } from 'fs';
import path from 'path';

import {
  CUSTOM_STYLE_PRIORITY_INSTRUCTION,
  KEEP_CUSTOM_STYLE_ADDRESS,
  MAX_CUSTOM_STYLE_LENGTH,
  MAX_STYLE_RULE_NAME_LENGTH,
  activeStyleLabel,
  appendCustomStyleToTemplate,
  applyStyleRuleToRequest,
  composerCustomStyleSentence,
  findActiveStyleRule,
  isStyleRuleApplicable,
  normalizeStyleRule,
  normalizeStyleRules,
  parseAppGroupStyleRuleItems,
  resolveCleanupStyleForKeyboard,
  rewriteCustomStyleSentence,
  styleRuleHasEffect,
  summarizeStyleRule,
  toAppGroupStyleRuleItems,
  type KeyboardStyleRule,
} from '@/lib/keyboardStyleRules';

const customRule: KeyboardStyleRule = {
  id: 'rule-slack',
  name: 'Slack Concise',
  enabled: true,
  style: { mode: 'custom', instruction: 'Be brief and direct' },
  overrides: { language: 'en-US', translationTarget: 'es' },
};

const rawRule: KeyboardStyleRule = {
  id: 'rule-raw',
  name: 'Code Raw',
  enabled: true,
  style: { mode: 'raw' },
  overrides: { language: 'auto', translationTarget: 'off' },
};

describe('keyboardStyleRules', () => {
  it('normalizes valid rules, trims fields, deduplicates ids, and drops malformed entries', () => {
    const longName = 'A'.repeat(MAX_STYLE_RULE_NAME_LENGTH + 20);
    const longInstruction = 'B'.repeat(MAX_CUSTOM_STYLE_LENGTH + 40);
    const normalized = normalizeStyleRules([
      null,
      { id: '', name: 'Missing id', style: { mode: 'raw' } },
      { id: 'r1', name: '   ', style: { mode: 'raw' } },
      {
        id: 'r1',
        name: `  ${longName}  `,
        enabled: true,
        style: { mode: 'custom', instruction: `  ${longInstruction}  ` },
        overrides: { language: ' es ', translationTarget: ' fr ' },
      },
      { id: 'r1', name: 'Duplicate id', style: { mode: 'raw' } },
      {
        id: 'r2',
        name: 'Preset',
        enabled: false,
        style: { mode: 'preset', tone: 'formal' },
      },
      {
        id: 'r3',
        name: 'Invalid preset falls back to default',
        style: { mode: 'preset', tone: 'bogus' },
      },
    ]);

    expect(normalized).toHaveLength(3);
    expect(normalized[0].name).toHaveLength(MAX_STYLE_RULE_NAME_LENGTH);
    expect(normalized[0].style).toEqual({
      mode: 'custom',
      instruction: 'B'.repeat(MAX_CUSTOM_STYLE_LENGTH),
    });
    expect(normalized[0].overrides).toEqual({ language: 'es', translationTarget: 'fr' });
    expect(normalized[1].enabled).toBe(false);
    expect(normalized[1].style).toEqual({ mode: 'preset', tone: 'formal' });
    expect(normalized[2].style).toEqual({ mode: 'default' });
    expect(normalizeStyleRule('not-an-object')).toBeNull();
  });

  it('checks rule effect and applicability across modes', () => {
    expect(styleRuleHasEffect({ mode: 'raw' }, undefined)).toBe(true);
    expect(styleRuleHasEffect({ mode: 'preset', tone: 'casual' }, undefined)).toBe(true);
    expect(styleRuleHasEffect({ mode: 'custom', instruction: '   ' }, undefined)).toBe(false);
    expect(styleRuleHasEffect({ mode: 'custom', instruction: 'Use bullets' }, undefined)).toBe(
      true,
    );
    expect(styleRuleHasEffect({ mode: 'default' }, undefined)).toBe(false);
    expect(styleRuleHasEffect({ mode: 'default' }, { language: 'es' })).toBe(true);

    expect(isStyleRuleApplicable(rawRule, 'local', false)).toBe(true);
    expect(isStyleRuleApplicable(customRule, 'local', true)).toBe(false);
    expect(isStyleRuleApplicable(customRule, null, true)).toBe(false);
    expect(isStyleRuleApplicable(customRule, 'openwhispr', false)).toBe(false);
    expect(isStyleRuleApplicable(customRule, 'openwhispr', true)).toBe(true);
    expect(isStyleRuleApplicable(customRule, 'providers', true)).toBe(true);
  });

  it('resolves cleanup style from cleanup mode regardless of dictation mode', () => {
    expect(
      resolveCleanupStyleForKeyboard(
        { cleanupMode: 'openwhispr', cleanupEnabled: true },
        {
          keyboardTone: 'default',
          customStyle: 'Write it as a formal email.',
          fromStyleRule: true,
        },
      ),
    ).toEqual({ customStyle: 'Write it as a formal email.', fromStyleRule: true });

    expect(
      resolveCleanupStyleForKeyboard(
        { cleanupMode: 'providers', cleanupEnabled: true },
        { keyboardTone: 'formal', customStyle: undefined, fromStyleRule: false },
      ),
    ).toEqual({ tone: 'formal' });

    expect(
      resolveCleanupStyleForKeyboard(
        { cleanupMode: 'local', cleanupEnabled: true },
        { keyboardTone: 'formal', customStyle: 'Write it as a formal email.', fromStyleRule: true },
      ),
    ).toEqual({});

    expect(
      resolveCleanupStyleForKeyboard(
        { cleanupMode: 'openwhispr', cleanupEnabled: false },
        { keyboardTone: 'formal', customStyle: undefined, fromStyleRule: false },
      ),
    ).toEqual({});

    expect(
      resolveCleanupStyleForKeyboard(
        { cleanupMode: undefined, cleanupEnabled: true },
        { keyboardTone: 'formal', customStyle: undefined, fromStyleRule: false },
      ),
    ).toEqual({});
  });

  it('summarizes rules and resolves activeStyleLabel', () => {
    expect(summarizeStyleRule(customRule)).toBe('Custom style · English (US) · → Spanish');
    expect(summarizeStyleRule(rawRule)).toBe('Raw · No cleanup · Auto language · No translation');
    expect(
      activeStyleLabel({
        keyboardTone: 'formal',
        keyboardStyleRules: [customRule],
        activeKeyboardStyleRuleId: 'rule-slack',
      }),
    ).toBe('Slack Concise');
    expect(
      activeStyleLabel({
        keyboardTone: 'formal',
        keyboardStyleRules: [{ ...customRule, enabled: false }],
        activeKeyboardStyleRuleId: 'rule-slack',
      }),
    ).toBe('Formal');
    expect(findActiveStyleRule([customRule], 'missing')).toBeNull();
  });

  it('round-trips enabled rules through App Group JSON with translation labels', () => {
    const items = toAppGroupStyleRuleItems([
      customRule,
      { ...rawRule, enabled: false },
      {
        id: 'rule-preset',
        name: 'Work Formal',
        enabled: true,
        style: { mode: 'preset', tone: 'formal' },
      },
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: 'rule-slack',
      name: 'Slack Concise',
      mode: 'custom',
      customStyle: 'Be brief and direct',
      language: 'en-US',
      translationTarget: 'es',
      translationLabel: 'Spanish',
    });

    const parsed = parseAppGroupStyleRuleItems(JSON.stringify(items));
    expect(parsed).toEqual([
      customRule,
      {
        id: 'rule-preset',
        name: 'Work Formal',
        enabled: true,
        style: { mode: 'preset', tone: 'formal' },
      },
    ]);
    expect(parseAppGroupStyleRuleItems('invalid')).toEqual([]);
  });

  it('applies rule style, language, and translation overrides cleanly', () => {
    expect(
      applyStyleRuleToRequest(
        { language: 'en', keyboardTone: 'formal', translationTarget: 'fr' },
        null,
      ),
    ).toEqual({
      language: 'en',
      cleanupLanguage: undefined,
      keyboardTone: 'formal',
      customStyle: undefined,
      skipCleanup: false,
      fromStyleRule: false,
      translationTarget: 'fr',
    });

    expect(
      applyStyleRuleToRequest(
        { language: 'fr', keyboardTone: 'casual', translationTarget: 'de' },
        customRule,
      ),
    ).toEqual({
      language: 'en',
      languageOverride: 'en',
      cleanupLanguage: 'en-US',
      keyboardTone: 'default',
      customStyle: 'Be brief and direct',
      skipCleanup: false,
      fromStyleRule: true,
      translationTarget: 'es',
    });

    expect(
      applyStyleRuleToRequest(
        { language: 'en', keyboardTone: 'casual', translationTarget: 'es' },
        rawRule,
      ),
    ).toEqual({
      language: undefined,
      languageOverride: null,
      cleanupLanguage: null,
      keyboardTone: 'default',
      customStyle: undefined,
      skipCleanup: true,
      fromStyleRule: true,
      translationTarget: undefined,
    });

    expect(
      applyStyleRuleToRequest(
        { language: 'en', keyboardTone: 'default', translationTarget: 'es', localOnly: true },
        customRule,
      ).translationTarget,
    ).toBeUndefined();
  });

  it('formats custom style cleanup and composer instructions with sentence punctuation', () => {
    const cleanup = appendCustomStyleToTemplate('BASE', 'Use short bullets');
    expect(cleanup).toContain('BASE\n\nApply this style: Use short bullets. Restyle only;');
    expect(cleanup).toContain('This style overrides any instruction');
    expect(cleanup).toContain(
      'keeps each "you" form (such as du/Sie) as spoken unless this style asks for another.',
    );

    const alreadyPunctuated = appendCustomStyleToTemplate('BASE', 'Keep it brief!');
    expect(alreadyPunctuated).toContain('Apply this style: Keep it brief! Restyle only;');

    expect(composerCustomStyleSentence('Write like a senior engineer')).toContain(
      'In this composition context, the style governs voice, formatting, and wording only',
    );
    expect(rewriteCustomStyleSentence('Write like a senior engineer')).toContain(
      'Apply this style to the full rewritten text without shortening or omitting any content.',
    );
  });

  it('sends the same custom style sentences from the Swift keyboard and desktop', () => {
    const root = path.resolve(__dirname, '../../../..');
    const swift = readFileSync(
      path.join(
        root,
        'openwhispr-mobile/plugins/keyboard-extension/ios/DirectDictationConfig.swift',
      ),
      'utf8',
    );
    const desktop = readFileSync(path.join(root, 'src/config/prompts/toneStyle.ts'), 'utf8');
    for (const sentence of [CUSTOM_STYLE_PRIORITY_INSTRUCTION, KEEP_CUSTOM_STYLE_ADDRESS]) {
      expect(swift).toContain(JSON.stringify(sentence));
      expect(desktop.replace(/\\'/g, "'")).toContain(sentence);
    }
  });
});
