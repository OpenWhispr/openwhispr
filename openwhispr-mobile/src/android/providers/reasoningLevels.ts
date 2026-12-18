/**
 * Supported BYOK reasoning levels per provider and model on Android (Variant A, BYOK-only V1).
 *
 * Scope rules:
 * - Shown and sent only for Text cleanup (`cleanup`) and Assistant (`agent`).
 * - Hidden completely on OpenWhispr Cloud, On device (local models keep thinking off),
 *   custom servers, and BYOK models that do not support selectable reasoning levels.
 * - `Auto` (`undefined`) leaves the provider/cleanup default in place.
 */

export type ReasoningEffortLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type ReasoningTaskScope = 'cleanup' | 'agent';

export interface ReasoningCapability {
  readonly options: readonly ReasoningEffortLevel[];
  /** Floor sent automatically for Text cleanup when set to Auto (e.g. Gemini Flash-Lite). */
  readonly cleanupDefault?: ReasoningEffortLevel;
  /** The model's server default when Auto omits an explicit level. */
  readonly defaultLevel?: ReasoningEffortLevel;
}

const OPENAI_FULL: ReasoningCapability = {
  options: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  defaultLevel: 'medium',
};

const CAPABILITIES: Readonly<Record<string, Readonly<Record<string, ReasoningCapability>>>> = {
  openai: {
    'gpt-6-astra': { options: ['low', 'medium', 'high', 'xhigh', 'max'] },
    'gpt-6.1-sol': { options: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: 'medium' },
    'gpt-6-luna': OPENAI_FULL,
    'gpt-5.6-sol': OPENAI_FULL,
    'gpt-5.6-terra': OPENAI_FULL,
    'gpt-5.6-luna': OPENAI_FULL,
    'gpt-5.5': { options: ['none', 'low', 'medium', 'high', 'xhigh'], defaultLevel: 'medium' },
    'gpt-5.2': { options: ['none', 'low', 'medium', 'high', 'xhigh'], defaultLevel: 'none' },
    'gpt-5-mini': { options: ['minimal', 'low', 'medium', 'high'], defaultLevel: 'medium' },
    'gpt-5-nano': { options: ['minimal', 'low', 'medium', 'high'], defaultLevel: 'medium' },
  },
  gemini: {
    'gemini-3.5-flash-lite': {
      options: ['minimal', 'low', 'medium', 'high'],
      cleanupDefault: 'minimal',
      defaultLevel: 'minimal',
    },
    'gemini-3.1-flash-lite': {
      options: ['minimal', 'low', 'medium', 'high'],
      cleanupDefault: 'minimal',
      defaultLevel: 'minimal',
    },
    'gemini-3-flash-preview': {
      options: ['minimal', 'low', 'medium', 'high'],
      cleanupDefault: 'minimal',
      defaultLevel: 'medium',
    },
    'gemini-3.8-flash': {
      options: ['low', 'medium', 'high'],
      cleanupDefault: 'low',
      defaultLevel: 'medium',
    },
    'gemini-4-hydrogen': {
      options: ['low', 'medium', 'high'],
      cleanupDefault: 'low',
      defaultLevel: 'medium',
    },
    'gemini-4-neon': {
      options: ['low', 'medium', 'high'],
      cleanupDefault: 'low',
      defaultLevel: 'medium',
    },
    'gemini-4-carbon': {
      options: ['low', 'medium', 'high'],
      cleanupDefault: 'low',
      defaultLevel: 'medium',
    },
  },
  groq: {
    'openai/gpt-oss-120b': { options: ['low', 'medium', 'high'], defaultLevel: 'medium' },
    'openai/gpt-oss-20b': { options: ['low', 'medium', 'high'], defaultLevel: 'medium' },
  },
  openrouter: {
    'openai/gpt-6-luna': OPENAI_FULL,
    'openai/gpt-6.1-terra': OPENAI_FULL,
    'openai/gpt-oss-120b': { options: ['low', 'medium', 'high'], defaultLevel: 'medium' },
    'google/gemini-3.5-flash-lite': {
      options: ['minimal', 'low', 'medium', 'high'],
      defaultLevel: 'minimal',
    },
    'google/gemini-3.6-flash': {
      options: ['minimal', 'low', 'medium', 'high'],
      defaultLevel: 'medium',
    },
    'google/gemini-3.8-flash': { options: ['low', 'medium', 'high'], defaultLevel: 'medium' },
    'deepseek/deepseek-v4.1-flash': { options: ['none', 'low', 'medium', 'high'] },
  },
};

export function taskSupportsReasoningLevels(scope: string): scope is ReasoningTaskScope {
  return scope === 'cleanup' || scope === 'agent';
}

export function getReasoningCapability(
  providerId: string | undefined,
  modelId: string | undefined,
): ReasoningCapability | null {
  if (!providerId || !modelId || providerId === 'custom' || providerId.startsWith('custom:'))
    return null;
  const capability = CAPABILITIES[providerId]?.[modelId];
  return capability && capability.options.length > 1 ? capability : null;
}

export function normalizeReasoningEffort(
  providerId: string | undefined,
  modelId: string | undefined,
  effort: string | undefined | null,
): ReasoningEffortLevel | undefined {
  if (!effort) return undefined;
  const capability = getReasoningCapability(providerId, modelId);
  return capability?.options.includes(effort as ReasoningEffortLevel)
    ? (effort as ReasoningEffortLevel)
    : undefined;
}

export function scopedReasoningEffort(
  scope: string,
  providerId: string | undefined,
  modelId: string | undefined,
  effort: string | undefined | null,
): ReasoningEffortLevel | undefined {
  if (!taskSupportsReasoningLevels(scope)) return undefined;
  return normalizeReasoningEffort(providerId, modelId, effort);
}
