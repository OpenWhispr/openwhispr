import { useEffect, useState } from 'react';
import { AccessibilityInfo } from 'react-native';

let cachedReduceMotion = false;
let initialized = false;
let eventSeen = false;
const listeners = new Set<(value: boolean) => void>();

function notify(next: boolean): void {
  if (next === cachedReduceMotion) return;
  cachedReduceMotion = next;
  for (const listener of listeners) {
    listener(next);
  }
}

function ensureSubscribed(): void {
  if (initialized) return;
  initialized = true;

  AccessibilityInfo.addEventListener?.('reduceMotionChanged', (enabled) => {
    eventSeen = true;
    notify(Boolean(enabled));
  });

  AccessibilityInfo.isReduceMotionEnabled?.()
    ?.then((enabled) => {
      if (!eventSeen) {
        notify(Boolean(enabled));
      }
    })
    .catch(() => undefined);
}

/**
 * Tracks the OS "Reduce Motion" accessibility preference using React Native's
 * built-in AccessibilityInfo API (safe in Jest without Reanimated mocks).
 */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(cachedReduceMotion);

  useEffect(() => {
    ensureSubscribed();
    if (cachedReduceMotion !== reduced) {
      setReduced(cachedReduceMotion);
    }
    const listener = (next: boolean) => setReduced(next);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, [reduced]);

  return reduced;
}
