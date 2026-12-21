import { planDragonImport } from "../dragonImport";
import { normalizeSnippetKey } from "./shared/sanitize";
import { MAX_APP_RULES, ruleTargetKey, type AppDictationRule } from "../../config/toneStyle";
import { isValidTransformId, MAX_CUSTOM_TRANSFORMS } from "../transforms";
import type { Snippet } from "../../utils/snippets";

export interface ImportedTransform {
  id: string;
  name: string;
  instructions: string;
  respectToneStyle?: boolean;
  presetId?: string;
}

export interface RendererImportPayload {
  dictionary: string[];
  snippets: Snippet[];
  appRules: AppDictationRule[];
  customTransforms: ImportedTransform[];
}

export interface RendererImportPlan {
  dictionary: { add: string[]; skipped: number; overLimit: number };
  snippets: { add: Snippet[]; skipped: number };
  appRules: { add: AppDictationRule[]; skipped: number; overLimit: number };
  customTransforms: { add: ImportedTransform[]; skipped: number; overLimit: number };
}

/**
 * Pure diff against live renderer store slices so both the Preview Dialog and
 * Commit path compute identical duplicate, validation, and cap counts without
 * mutating state. Mirrors `normalizeAppRules` and `normalizeCustomTransforms`
 * so reported counts match what the store persists.
 */
export function planRendererImport(
  incoming: Partial<RendererImportPayload>,
  existing: {
    customDictionary: string[];
    snippets: Snippet[];
    appDictationRules: AppDictationRule[];
    customTransforms: ImportedTransform[];
  }
): RendererImportPlan {
  const dictPlan = planDragonImport(incoming.dictionary ?? [], existing.customDictionary);

  const existingSnippetKeys = new Set(existing.snippets.map((s) => normalizeSnippetKey(s.trigger)));
  const freshSnippets: Snippet[] = [];
  for (const snippet of incoming.snippets ?? []) {
    const key = normalizeSnippetKey(snippet.trigger);
    if (!key || existingSnippetKeys.has(key)) continue;
    existingSnippetKeys.add(key);
    freshSnippets.push(snippet);
  }

  const existingRuleKeys = new Set(
    existing.appDictationRules.map((rule) => ruleTargetKey(rule.match))
  );
  const existingRuleIds = new Set(existing.appDictationRules.map((rule) => rule.id));
  const freshRulesAll: AppDictationRule[] = [];
  let validIncomingRules = 0;
  for (const rule of incoming.appRules ?? []) {
    const id = typeof rule?.id === "string" ? rule.id.trim() : "";
    const name = typeof rule?.name === "string" ? rule.name.trim() : "";
    const targetKey = rule?.match ? ruleTargetKey(rule.match) : "";
    if (!id || !name || !targetKey || targetKey === "site:" || targetKey === "app:") continue;
    validIncomingRules += 1;
    if (existingRuleKeys.has(targetKey) || existingRuleIds.has(id)) continue;
    existingRuleKeys.add(targetKey);
    existingRuleIds.add(id);
    freshRulesAll.push(rule);
  }
  const rulesCapacity = Math.max(0, MAX_APP_RULES - existing.appDictationRules.length);
  const addRules = freshRulesAll.slice(0, rulesCapacity);

  const existingTransformNames = new Set(
    existing.customTransforms.map((tr) => tr.name.trim().toLowerCase())
  );
  const existingTransformIds = new Set(existing.customTransforms.map((tr) => tr.id));
  const freshTransformsAll: ImportedTransform[] = [];
  let validIncomingTransforms = 0;
  for (const tr of incoming.customTransforms ?? []) {
    const nameKey = typeof tr?.name === "string" ? tr.name.trim().toLowerCase() : "";
    const instructions = typeof tr?.instructions === "string" ? tr.instructions.trim() : "";
    if (!nameKey || !instructions || !isValidTransformId(tr?.id)) continue;
    validIncomingTransforms += 1;
    if (existingTransformNames.has(nameKey) || existingTransformIds.has(tr.id)) continue;
    existingTransformNames.add(nameKey);
    existingTransformIds.add(tr.id);
    freshTransformsAll.push(tr);
  }
  const transformCapacity = Math.max(0, MAX_CUSTOM_TRANSFORMS - existing.customTransforms.length);
  const addTransforms = freshTransformsAll.slice(0, transformCapacity);

  return {
    dictionary: {
      add: dictPlan.add,
      skipped: dictPlan.skippedExisting,
      overLimit: dictPlan.overLimit,
    },
    snippets: {
      add: freshSnippets,
      skipped: (incoming.snippets?.length ?? 0) - freshSnippets.length,
    },
    appRules: {
      add: addRules,
      skipped: validIncomingRules - freshRulesAll.length,
      overLimit: freshRulesAll.length - addRules.length,
    },
    customTransforms: {
      add: addTransforms,
      skipped: validIncomingTransforms - freshTransformsAll.length,
      overLimit: freshTransformsAll.length - addTransforms.length,
    },
  };
}

/**
 * Apply the additive renderer slices after `importerCommit` succeeds.
 * Never overwrites existing user dictionary words, snippets, app rules, or transforms.
 */
export function applyRendererImport(
  payload: Partial<RendererImportPayload>,
  store: {
    customDictionary: string[];
    snippets: Snippet[];
    appDictationRules: AppDictationRule[];
    customTransforms: ImportedTransform[];
    updateCustomDictionary: (diff: { add: string[] }, listsOwner?: number) => void;
    setSnippets: (snippets: Snippet[], listsOwner?: number) => void;
    setAppDictationRules: (rules: AppDictationRule[]) => void;
    setCustomTransforms: (transforms: ImportedTransform[]) => void;
  },
  listsOwner?: number
): {
  dictionaryAdded: number;
  snippetsAdded: number;
  appRulesAdded: number;
  customTransformsAdded: number;
} {
  const plan = planRendererImport(payload, store);

  if (plan.dictionary.add.length > 0) {
    store.updateCustomDictionary({ add: plan.dictionary.add }, listsOwner);
  }
  if (plan.snippets.add.length > 0) {
    store.setSnippets([...store.snippets, ...plan.snippets.add], listsOwner);
  }
  if (plan.appRules.add.length > 0) {
    store.setAppDictationRules([...store.appDictationRules, ...plan.appRules.add]);
  }
  if (plan.customTransforms.add.length > 0) {
    store.setCustomTransforms([...store.customTransforms, ...plan.customTransforms.add]);
  }

  return {
    dictionaryAdded: plan.dictionary.add.length,
    snippetsAdded: plan.snippets.add.length,
    appRulesAdded: plan.appRules.add.length,
    customTransformsAdded: plan.customTransforms.add.length,
  };
}
