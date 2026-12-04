export type OnboardingMode = 'cloud' | 'private';

export type OnboardingStep =
  | 'splash'
  | 'signin'
  | 'pitch'
  | 'how'
  | 'practiceDictate'
  | 'practiceAssistant'
  | 'practiceEdit'
  | 'languages'
  | 'apps'
  | 'microphone'
  | 'overlay'
  | 'accessibility'
  | 'battery'
  | 'notifications'
  | 'mode'
  | 'privateSetup'
  | 'privateReady'
  | 'ready';

const SHARED: OnboardingStep[] = [
  'splash',
  'signin',
  'pitch',
  'how',
  'practiceDictate',
  'practiceAssistant',
  'practiceEdit',
  'languages',
  'apps',
  'overlay',
  'accessibility',
  'battery',
  'notifications',
  'mode',
];

// A phone restored from the backup of one that finished onboarding (a new phone or a
// reinstall) skips the pitch, How it works and the practices and starts at Languages (F2).
const TOUR: OnboardingStep[] = [
  'pitch',
  'how',
  'practiceDictate',
  'practiceAssistant',
  'practiceEdit',
];

// The practices first ask for the microphone. A returning phone skips them, and Android never
// restores permissions on a reinstall, so it gets a Microphone screen before Overlay instead. The
// full tour is unchanged (Josh, 3 Dec).
function returningSteps(): OnboardingStep[] {
  const steps = SHARED.filter((step) => !TOUR.includes(step));
  steps.splice(steps.indexOf('overlay'), 0, 'microphone');
  return steps;
}

// Private downloads its models first; Cloud's Done opens the Pro offer, which is not a step.
export function stepsFor(mode: OnboardingMode, returning = false): OnboardingStep[] {
  const shared = returning ? returningSteps() : SHARED;
  return mode === 'private'
    ? [...shared, 'privateSetup', 'privateReady', 'ready']
    : [...shared, 'ready'];
}

/** A step with nothing left to ask, such as Microphone when it is already allowed, is passed over. */
export type SkipStep = (step: OnboardingStep) => boolean;

export function nextStep(
  step: OnboardingStep,
  mode: OnboardingMode,
  returning = false,
  skip: SkipStep = () => false,
): OnboardingStep | null {
  const steps = stepsFor(mode, returning);
  const index = steps.indexOf(step);
  if (index < 0) return null;
  return steps.slice(index + 1).find((next) => !skip(next)) ?? null;
}

export function previousStep(
  step: OnboardingStep,
  mode: OnboardingMode,
  returning = false,
  skip: SkipStep = () => false,
): OnboardingStep | null {
  const steps = stepsFor(mode, returning);
  const index = steps.indexOf(step);
  if (index <= 0) return null;
  return (
    steps
      .slice(0, index)
      .reverse()
      .find((previous) => !skip(previous)) ?? null
  );
}

const STEP_KEY = 'android-onboarding-v3-step';
const MODE_KEY = 'android-onboarding-v3-mode';
const RETURNING_KEY = 'android-onboarding-v3-returning';

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

// Steps saved by the v3 build, before the practices became dictate, assistant and edit.
const RENAMED: Record<string, OnboardingStep> = {
  practiceMessage: 'practiceDictate',
  practiceEmail: 'practiceAssistant',
  practiceList: 'practiceEdit',
};

export function savedStep(): OnboardingStep {
  const stored = read(STEP_KEY);
  const saved = (stored && (RENAMED[stored] ?? stored)) as OnboardingStep | null;
  const known = [...stepsFor('cloud'), ...stepsFor('private'), ...stepsFor('cloud', true)];
  return saved && known.includes(saved) ? saved : 'splash';
}

export function savedMode(): OnboardingMode {
  return read(MODE_KEY) === 'private' ? 'private' : 'cloud';
}

export function savedReturning(): boolean {
  return read(RETURNING_KEY) === 'true';
}

export function saveProgress(step: OnboardingStep, mode: OnboardingMode, returning = false): void {
  try {
    localStorage.setItem(STEP_KEY, step);
    localStorage.setItem(MODE_KEY, mode);
    localStorage.setItem(RETURNING_KEY, String(returning));
  } catch {
    /* Progress is a convenience; a lost write only replays a screen. */
  }
}

export function clearProgress(): void {
  try {
    localStorage.removeItem(STEP_KEY);
    localStorage.removeItem(MODE_KEY);
    localStorage.removeItem(RETURNING_KEY);
    localStorage.removeItem('android-onboarding-step');
  } catch {
    /* Nothing to clear. */
  }
}
