import { useConfigStore } from '@/android/store/useConfigStore';
import type {
  AndroidCleanupModelId,
  AndroidTextEditModelId,
  AndroidTextModelId,
} from '@/android/types';
import { DEFAULT_TEXT_MODEL, defaultCleanupModel, modelSupported } from './models';

export const TEXT_EDIT_MODELS: readonly AndroidTextEditModelId[] = [
  'openwhispr-text-edit-0.8b-v1-q8_0',
  'openwhispr-text-edit-2b-v1-q4_k_m',
  'openwhispr-text-edit-4b-v1-q4_k_m',
];

export const GENERAL_TEXT_MODELS: readonly AndroidTextModelId[] = [
  'qwen-small',
  'qwen-balanced',
  'qwen35-2b',
];

export const CLEANUP_MODELS: readonly AndroidCleanupModelId[] = [
  ...TEXT_EDIT_MODELS,
  'qwen35-2b',
  'qwen-balanced',
  'qwen-small',
];

export function isTextEditModel(model: string): model is AndroidTextEditModelId {
  return (TEXT_EDIT_MODELS as readonly string[]).includes(model);
}

export function isCleanupModel(model: string): model is AndroidCleanupModelId {
  return (CLEANUP_MODELS as readonly string[]).includes(model);
}

export function selectedTextModelFor(
  config: { androidTextModel?: string } | null | undefined,
): AndroidTextModelId {
  const saved = config?.androidTextModel;
  return saved && (GENERAL_TEXT_MODELS as readonly string[]).includes(saved)
    ? (saved as AndroidTextModelId)
    : DEFAULT_TEXT_MODEL;
}

export function selectedCleanupModel(
  config: { androidCleanupModel?: string } | null | undefined = useConfigStore.getState().config,
): AndroidCleanupModelId {
  const saved = config?.androidCleanupModel;
  return saved && isCleanupModel(saved) && modelSupported(saved) ? saved : defaultCleanupModel();
}
