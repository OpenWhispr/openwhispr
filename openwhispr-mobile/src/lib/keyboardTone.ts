import type { KeyboardTone, ProcessingMode } from '@/types';

export const KEYBOARD_TONES: { value: KeyboardTone; label: string; description: string }[] = [
  { value: 'default', label: 'Balanced', description: 'Clean and natural, no tone shift' },
  { value: 'formal', label: 'Formal', description: 'Professional and polished' },
  { value: 'casual', label: 'Casual', description: 'Relaxed and conversational' },
  { value: 'very_casual', label: 'Very Casual', description: 'Loose and informal' },
  { value: 'excited', label: 'Excited', description: 'Energetic and enthusiastic' },
];

export const DEFAULT_KEYBOARD_TONE: KeyboardTone = 'default';

// Tone is a Cloud cleanup option: Private mode's On-Device cleanup takes none, and
// cleanup-off skips the rewrite entirely.
export function isToneApplicable(
  mode: ProcessingMode,
  cleanupEnabled: boolean | undefined,
): boolean {
  return (mode === 'cloud' || mode === 'providers') && (cleanupEnabled ?? true);
}

export function toneLabel(value: KeyboardTone): string {
  return KEYBOARD_TONES.find((tone) => tone.value === value)?.label ?? 'Balanced';
}
