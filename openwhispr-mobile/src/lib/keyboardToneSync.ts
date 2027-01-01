import { AppState } from 'react-native';
import type { KeyboardStyleRule, KeyboardTone } from '@/types';
import { cloudAccessFor, cloudCleanupNeedsAccount, workflowSelection } from '@/lib/aiWorkflows';
import { KEYBOARD_TONES, DEFAULT_KEYBOARD_TONE, isToneApplicable } from '@/lib/keyboardTone';
import {
  findActiveStyleRule,
  normalizeStyleRule,
  normalizeStyleRules,
  parseAppGroupStyleRuleItems,
  toAppGroupStyleRuleItems,
} from '@/lib/keyboardStyleRules';
import { useConfigStore } from '@/store/useConfigStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { AppGroupStorage, APP_GROUP_KEYS } from '../../modules/app-group-storage/src';

const VALID = new Set<string>(KEYBOARD_TONES.map((tone) => tone.value));

// Tracks in-flight local writes until their async `updateConfig` commits to `useConfigStore`,
// preventing rapid sequential toggles or foreground reconciliations from clobbering them.
let pendingSavedRules: KeyboardStyleRule[] | null = null;
let pendingActiveRuleId: string | null | undefined;
let pendingWriteCount = 0;

function coerceTone(value: string | null | undefined): KeyboardTone {
  return value && VALID.has(value) ? (value as KeyboardTone) : DEFAULT_KEYBOARD_TONE;
}

export function readConfiguredStyleRules(): KeyboardStyleRule[] {
  if (pendingSavedRules) return pendingSavedRules;
  const config = useConfigStore.getState().config;
  if (config) return normalizeStyleRules(config.keyboardStyleRules);
  // Cold launch before config hydration: fall back to the last rules mirrored into App Group.
  return parseAppGroupStyleRuleItems(AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_STYLE_RULES));
}

function resolveActiveRuleFromAppGroup(): KeyboardStyleRule | null {
  const activeId = AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_ACTIVE_STYLE_RULE_ID);
  if (!activeId) return null;
  return findActiveStyleRule(readConfiguredStyleRules(), activeId);
}

// Reads the current sticky tone and freezes it for the in-flight job, tagged
// with the job id. Called at record-start so a later tone change can't affect a
// job already recording, and a stale snapshot can't leak into a different job.
export function snapshotKeyboardTone(jobId: string): KeyboardTone {
  const tone = coerceTone(AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_DICTATION_TONE));
  AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_RECORDING_TONE, tone);
  AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_RECORDING_TONE_JOB_ID, jobId);
  return tone;
}

// Returns the per-job snapshot ONLY when it belongs to this job. On any
// mismatch/absence (orphan/recovery, or a snapshot superseded by a newer job)
// it returns Default, never the live sticky tone.
export function readKeyboardToneSnapshot(jobId: string | null | undefined): KeyboardTone {
  const snapJobId = AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_RECORDING_TONE_JOB_ID);
  if (jobId && snapJobId && snapJobId === jobId) {
    return coerceTone(AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_RECORDING_TONE));
  }
  return DEFAULT_KEYBOARD_TONE;
}

// Freezes the active custom style rule (or empty string for none) for the in-flight job.
export function snapshotKeyboardStyleRule(jobId: string): KeyboardStyleRule | null {
  const rule = resolveActiveRuleFromAppGroup();
  AppGroupStorage.setItem(
    APP_GROUP_KEYS.KEYBOARD_RECORDING_STYLE_RULE,
    rule ? JSON.stringify(rule) : '',
  );
  AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_RECORDING_STYLE_RULE_JOB_ID, jobId);
  return rule;
}

// Returns the frozen custom style rule ONLY when it belongs to this job.
export function readKeyboardStyleRuleSnapshot(
  jobId: string | null | undefined,
): KeyboardStyleRule | null {
  const snapJobId = AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_RECORDING_STYLE_RULE_JOB_ID);
  if (!jobId || !snapJobId || snapJobId !== jobId) return null;
  const raw = AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_RECORDING_STYLE_RULE);
  if (!raw) return null;
  try {
    return normalizeStyleRule(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeAppGroupDictationTone(): void {
  const config = useConfigStore.getState().config;
  if (!config) return;
  const tone = config.keyboardTone ?? DEFAULT_KEYBOARD_TONE;
  AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_DICTATION_TONE, tone);
}

function writeAppGroupStyleRulesList(): void {
  const config = useConfigStore.getState().config;
  if (!config) return;
  const rules = normalizeStyleRules(config.keyboardStyleRules);
  AppGroupStorage.setItem(
    APP_GROUP_KEYS.KEYBOARD_STYLE_RULES,
    JSON.stringify(toAppGroupStyleRuleItems(rules)),
  );
}

function writeAppGroupStyleRules(): void {
  const config = useConfigStore.getState().config;
  if (!config) return;
  const rules = normalizeStyleRules(config.keyboardStyleRules);
  AppGroupStorage.setItem(
    APP_GROUP_KEYS.KEYBOARD_STYLE_RULES,
    JSON.stringify(toAppGroupStyleRuleItems(rules)),
  );
  const activeRule = findActiveStyleRule(rules, config.activeKeyboardStyleRuleId);
  if (activeRule) {
    AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_ACTIVE_STYLE_RULE_ID, activeRule.id);
  } else {
    AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_ACTIVE_STYLE_RULE_ID);
  }
}

let reconcilingCount = 0;

// Pull a keyboard-made tone or custom-rule change back into config so the settings UI reflects
// it. A missing or invalid App Group value means config remains the source of truth and is
// mirrored out instead.
export async function reconcileKeyboardToneFromAppGroup(): Promise<void> {
  const config = useConfigStore.getState().config;
  if (!config || pendingWriteCount > 0) return;

  reconcilingCount += 1;
  try {
    const rules = readConfiguredStyleRules();
    const rawTone = AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_DICTATION_TONE);
    const rawRuleId = AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_ACTIVE_STYLE_RULE_ID);

    const updates: Partial<{
      keyboardTone: KeyboardTone;
      activeKeyboardStyleRuleId: string | null;
    }> = {};

    if (rawTone === null || !VALID.has(rawTone)) {
      writeAppGroupDictationTone();
    } else {
      const storedTone = rawTone as KeyboardTone;
      const currentTone = config.keyboardTone ?? DEFAULT_KEYBOARD_TONE;
      if (storedTone !== currentTone) {
        updates.keyboardTone = storedTone;
      }
    }

    const currentRuleId = config.activeKeyboardStyleRuleId ?? null;
    if (rawRuleId) {
      const matched = findActiveStyleRule(rules, rawRuleId);
      if (matched) {
        if (matched.id !== currentRuleId) {
          updates.activeKeyboardStyleRuleId = matched.id;
        }
      } else {
        // Stale/deleted/disabled id in App Group: clear it and keep config valid.
        AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_ACTIVE_STYLE_RULE_ID);
        if (currentRuleId !== null) {
          updates.activeKeyboardStyleRuleId = null;
        }
      }
    } else if (rawRuleId === null && rawTone !== null && VALID.has(rawTone)) {
      // Keyboard explicitly cleared active rule (e.g. switched back to a built-in tone).
      if (currentRuleId !== null) {
        updates.activeKeyboardStyleRuleId = null;
      }
    }

    if (Object.keys(updates).length > 0) {
      await useConfigStore.getState().updateConfig(updates);
    }
  } finally {
    reconcilingCount = Math.max(0, reconcilingCount - 1);
    if (reconcilingCount === 0 && pendingWriteCount === 0) {
      writeAppGroupDictationTone();
      writeAppGroupStyleRules();
    }
  }
}

// Required lazily: the auth store loads the auth client, which callers like
// KeyboardSettingsScreen don't otherwise need.
function getAuthStore(): (typeof import('@/store/useAuthStore'))['useAuthStore'] {
  return (require('@/store/useAuthStore') as typeof import('@/store/useAuthStore')).useAuthStore;
}

function writeAppGroupApplicable(): void {
  const config = useConfigStore.getState().config;
  const mode = useProcessingModeStore.getState().activeMode;
  const cloudAccess = cloudAccessFor(getAuthStore().getState().user);
  const cleanupMode = cloudCleanupNeedsAccount(config, mode, cloudAccess)
    ? null
    : workflowSelection(config, 'cleanup', mode, cloudAccess).mode;
  const applicable = isToneApplicable(cleanupMode, config?.cleanupEnabled);
  AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_TONE_APPLICABLE, applicable ? '1' : '0');
}

function writeAppGroupToneState(): void {
  if (reconcilingCount === 0 && pendingWriteCount === 0) {
    writeAppGroupDictationTone();
    writeAppGroupStyleRules();
  }
  writeAppGroupApplicable();
}

function finishPendingWrite(savedRules?: KeyboardStyleRule[]): void {
  pendingWriteCount = Math.max(0, pendingWriteCount - 1);
  if (savedRules && pendingSavedRules === savedRules) {
    pendingSavedRules = null;
  }
  if (pendingWriteCount === 0) {
    pendingActiveRuleId = undefined;
    // Re-mirror persisted config once all optimistic writes settle so a rejected persistence
    // or interleaved write never leaves stale values in App Group.
    writeAppGroupToneState();
  }
}

// Shared picker setter for built-in tones: clears any active custom rule and writes the App Group
// keys immediately so the keyboard reflects the choice without waiting on async config persistence.
export function setKeyboardTone(tone: KeyboardTone): void {
  pendingActiveRuleId = null;
  pendingWriteCount += 1;
  AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_DICTATION_TONE, tone);
  AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_ACTIVE_STYLE_RULE_ID);
  useConfigStore
    .getState()
    .updateConfig({ keyboardTone: tone, activeKeyboardStyleRuleId: null })
    .catch(() => {})
    .finally(() => finishPendingWrite());
}

// Activates a custom style rule (or clears it when null) immediately in App Group and config.
export function setActiveKeyboardStyleRule(ruleId: string | null): void {
  const activeRule = findActiveStyleRule(readConfiguredStyleRules(), ruleId);
  const nextId = activeRule?.id ?? null;
  pendingActiveRuleId = nextId;
  pendingWriteCount += 1;
  if (nextId) {
    AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_ACTIVE_STYLE_RULE_ID, nextId);
  } else {
    AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_ACTIVE_STYLE_RULE_ID);
  }
  useConfigStore
    .getState()
    .updateConfig({ activeKeyboardStyleRuleId: nextId })
    .catch(() => {})
    .finally(() => finishPendingWrite());
}

// Saves the custom style rules list (and optional next active rule id), mirroring to App Group.
export function saveKeyboardStyleRules(
  rules: KeyboardStyleRule[],
  nextActiveRuleId?: string | null,
): void {
  const normalized = normalizeStyleRules(rules);
  pendingSavedRules = normalized;
  const candidateActiveId =
    nextActiveRuleId !== undefined
      ? nextActiveRuleId
      : pendingActiveRuleId !== undefined
        ? pendingActiveRuleId
        : (useConfigStore.getState().config?.activeKeyboardStyleRuleId ?? null);
  const resolvedActive = findActiveStyleRule(normalized, candidateActiveId)?.id ?? null;
  pendingActiveRuleId = resolvedActive;
  pendingWriteCount += 1;

  AppGroupStorage.setItem(
    APP_GROUP_KEYS.KEYBOARD_STYLE_RULES,
    JSON.stringify(toAppGroupStyleRuleItems(normalized)),
  );
  if (resolvedActive) {
    AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_ACTIVE_STYLE_RULE_ID, resolvedActive);
  } else {
    AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_ACTIVE_STYLE_RULE_ID);
  }

  useConfigStore
    .getState()
    .updateConfig({
      keyboardStyleRules: normalized,
      activeKeyboardStyleRuleId: resolvedActive,
    })
    .catch(() => {})
    .finally(() => finishPendingWrite(normalized));
}

export function startKeyboardToneSync(): () => void {
  writeAppGroupApplicable();
  // Mirror only the rules list before reconciling; never overwrite KEYBOARD_ACTIVE_STYLE_RULE_ID
  // before reconcileKeyboardToneFromAppGroup pulls any keyboard-made selection into config.
  writeAppGroupStyleRulesList();
  reconcileKeyboardToneFromAppGroup().catch(() => {});

  const unsubConfig = useConfigStore.subscribe((state, prevState) => {
    // Ignore transient `isLoading: true` updates before `config` changes, so an in-flight
    // `updateConfig` never reverts freshly written App Group keys back to the old config.
    if (state.config !== prevState.config) {
      writeAppGroupToneState();
    }
  });
  const unsubMode = useProcessingModeStore.subscribe((state, prevState) => {
    if (state.activeMode !== prevState.activeMode) {
      writeAppGroupToneState();
    }
  });
  const unsubAuth = getAuthStore().subscribe((state, prevState) => {
    if (state.user !== prevState.user) {
      writeAppGroupApplicable();
    }
  });
  const appStateSub = AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      reconcileKeyboardToneFromAppGroup().catch(() => {});
    }
  });

  return () => {
    unsubConfig();
    unsubMode();
    unsubAuth();
    appStateSub.remove();
  };
}
