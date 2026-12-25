import { PipTutorial, type PipStartOutcome } from '../../modules/pip-tutorial/src';
import { Sentry } from '@/lib/sentry';

// Bundled looping clips that walk through Settings ▸ Keyboards while the user
// is outside our app. Onboarding shows both toggles; Full Access recovery skips
// the initial keyboard-enable step since OpenWhispr is already added.
const PIP_VIDEOS = {
  install: 'keyboard-install',
  'full-access': 'keyboard-full-access',
} as const;

export type KeyboardPipTutorialVariant = keyof typeof PIP_VIDEOS;

// PiP preparation occasionally hangs on the native side. The tutorial is a nicety
// and the Settings hand-off behind it is not, so cap the wait rather than letting
// a stalled start block the thing the user actually asked for.
const START_TIMEOUT_MS = 2500;

type PipFailure = Exclude<PipStartOutcome, 'started'> | 'js_timeout';

// A newer start or a stop replaced this one, or the device has no PiP: nothing went wrong.
const EXPECTED_OUTCOMES: ReadonlySet<PipFailure> = new Set(['stopped', 'unsupported']);

// The user heads into Settings either way, so a failed start is invisible to them; report it.
function reportFailedStart(outcome: PipFailure): void {
  if (EXPECTED_OUTCOMES.has(outcome)) return;
  Sentry.captureMessage('Keyboard PiP tutorial did not start', {
    level: 'warning',
    tags: { pipOutcome: outcome.split(':')[0] },
    extra: { outcome },
  });
}

/** Resolves false (never rejects) when PiP is unsupported, unbundled, or slow. */
export async function startKeyboardPipTutorial(
  variant: KeyboardPipTutorialVariant = 'install',
): Promise<boolean> {
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  try {
    const outcome = await Promise.race([
      PipTutorial.start(PIP_VIDEOS[variant]),
      new Promise<'js_timeout'>((resolve) => {
        timeoutHandle = setTimeout(() => resolve('js_timeout'), START_TIMEOUT_MS);
      }),
    ]);
    if (outcome === 'started') return true;
    if (outcome === 'js_timeout') stopKeyboardPipTutorial();
    reportFailedStart(outcome);
    return false;
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

export function stopKeyboardPipTutorial(): void {
  PipTutorial.stop().catch(() => undefined);
}
