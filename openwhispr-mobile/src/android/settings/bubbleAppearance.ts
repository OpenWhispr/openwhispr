import { create } from 'zustand';
import {
  setBubbleAppearance,
  type BubbleAppearance,
} from '../../../modules/android-dictation/src/appearance';
import { useConfigStore } from '@/android/store/useConfigStore';
import { AndroidDictation } from '../../../modules/android-dictation/src';
import type { SettingsKey } from './strings';
import { assistantOffByWorkspace } from '@/android/lib/assistantPolicy';

const KEY = 'android-bubble-appearance-v1';
export const BUBBLE_SIZE = { min: 48, max: 80 };
type Look = Omit<BubbleAppearance, 'size'>;
export const DEFAULT_LOOK: Look = {
  opacity: 0.8,
  shrinkWhenIdle: true,
  shrinkToDot: false,
  shrinkInSearch: false,
};
export const DEFAULT_SIZE = 64;

function saved(): Look {
  try {
    return { ...DEFAULT_LOOK, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
  } catch {
    return DEFAULT_LOOK;
  }
}

/** The bubble's look. Size stays in the account config (Home reads it too); the rest is per phone. */
export const useBubbleLook = create<Look>(() => saved());

export function sizeLabel(size: number): SettingsKey {
  return size < 56 ? 'small' : size < 72 ? 'medium' : 'large';
}

/** Applies a change to the running bubble at once and keeps it for the next start. */
export function applyBubbleLook(change: Partial<Look> & { size?: number }) {
  const { size, ...look } = change;
  const next = { ...useBubbleLook.getState(), ...look };
  useBubbleLook.setState(next);
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // The native side keeps its own copy; this one only feeds the screen.
  }
  const currentSize = size ?? useConfigStore.getState().config?.androidBubbleSize ?? DEFAULT_SIZE;
  setBubbleAppearance({ size: currentSize, ...next });
}

export function saveBubbleSize(size: number) {
  void useConfigStore.getState().updateConfig({ androidBubbleSize: size });
}

const HOLD_KEY = 'android-bubble-hold-v1';

function savedAssistant(): boolean {
  try {
    // "nothing" is the PR #3336 "Hold the bubble: Nothing" choice, which this switch replaces.
    const saved = localStorage.getItem(HOLD_KEY);
    return saved !== 'talk' && saved !== 'nothing';
  } catch {
    return true;
  }
}

/**
 * Settings › Bubble › Assistant: on (default), holding the bubble opens the full menu (Assistant,
 * Translate, Edit selection, Settings); off, holding opens just Settings. A tap dictates either way.
 * Per phone.
 */
export const useBubbleAssistant = create<{ on: boolean }>(() => ({ on: savedAssistant() }));

/**
 * What the hold menu shows on the bubble: the assistant rows + Settings while the switch is on,
 * or only Settings ('talk', kept as the wire value for upgrades) when it is off or a managed
 * workspace has turned the assistant off. The switch itself stays as the user left it.
 */
export function bubbleHoldAction(): 'menu' | 'talk' {
  return useBubbleAssistant.getState().on && !assistantOffByWorkspace() ? 'menu' : 'talk';
}

/** Saves the switch and tells the running bubble, which keeps it for its next start. */
export function setBubbleAssistant(on: boolean) {
  useBubbleAssistant.setState({ on });
  try {
    localStorage.setItem(HOLD_KEY, on ? 'menu' : 'talk');
  } catch {
    // The native side keeps its own copy; this one only feeds the screen.
  }
  AndroidDictation?.setMenuContext?.({ holdAction: bubbleHoldAction() });
}
