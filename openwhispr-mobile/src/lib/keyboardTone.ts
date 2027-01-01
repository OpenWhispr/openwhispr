import type { InferenceMode, KeyboardTone } from '@/types';

export const KEYBOARD_TONES: { value: KeyboardTone; label: string; description: string }[] = [
  { value: 'default', label: 'Balanced', description: 'Clean and natural, no tone shift' },
  { value: 'formal', label: 'Formal', description: 'Professional and polished' },
  { value: 'casual', label: 'Casual', description: 'Relaxed and conversational' },
  { value: 'very_casual', label: 'Very Casual', description: 'Loose and informal' },
  { value: 'excited', label: 'Excited', description: 'Energetic and enthusiastic' },
];

export const DEFAULT_KEYBOARD_TONE: KeyboardTone = 'default';

// Tones and custom styles apply when cleanup runs off-device (Cloud or Bring Your Own Key)
// with Text Cleanup enabled. On-Device cleanup takes none, and cleanup-off skips the rewrite.
export function isToneApplicable(
  cleanupMode: InferenceMode | null | undefined,
  cleanupEnabled: boolean | undefined,
): boolean {
  return (cleanupMode === 'openwhispr' || cleanupMode === 'providers') && (cleanupEnabled ?? true);
}

export function toneLabel(value: KeyboardTone): string {
  return KEYBOARD_TONES.find((tone) => tone.value === value)?.label ?? 'Balanced';
}
