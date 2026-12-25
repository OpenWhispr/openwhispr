import { Platform } from 'react-native';
import { getOnboardingRoute, getStepProgress, useOnboardingStore } from '../useOnboardingStore';
import { OnboardingService } from '@/utils/onboarding';
import { logTutorialCompletion } from '@/lib/appsflyer';

jest.mock('@/lib/appsflyer', () => ({ logTutorialCompletion: jest.fn() }));
let mockConfig = { defaultMode: 'cloud' };
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: { getState: () => ({ config: mockConfig }) },
}));
jest.mock('@/utils/onboarding', () => ({
  FIRST_ONBOARDING_STEP: 'welcome',
  ONBOARDING_VERSION: 4,
  OnboardingService: {
    isOnboardingComplete: jest.fn(),
    completeOnboarding: jest.fn(),
    hasAttemptedTrackingAuthorizationRequest: jest.fn(),
    markTrackingAuthorizationRequestAttempted: jest.fn(),
    getProgress: jest.fn(),
    setProgress: jest.fn(),
    resetOnboarding: jest.fn(),
  },
}));
const service = jest.mocked(OnboardingService);

beforeEach(() => {
  jest.clearAllMocks();
  mockConfig = { defaultMode: 'cloud' };
  service.setProgress.mockResolvedValue();
  service.completeOnboarding.mockResolvedValue();
  service.isOnboardingComplete.mockResolvedValue(false);
  service.hasAttemptedTrackingAuthorizationRequest.mockResolvedValue(false);
  useOnboardingStore.setState(useOnboardingStore.getInitialState());
});

it('ignores a late callback from a step that has already advanced', async () => {
  await useOnboardingStore.getState().goToStep('keyboard-intro');
  await Promise.all([
    useOnboardingStore.getState().goNext('keyboard-intro'),
    useOnboardingStore.getState().goNext('keyboard-intro'),
  ]);
  expect(useOnboardingStore.getState().currentStep).toBe('keyboard-switch');
});

it.each([
  ['welcome', 'welcome'],
  ['unknown-old-step', 'welcome'],
  ['get-started', 'welcome'],
  ['security-first', 'welcome'],
  ['dictation-email', 'keyboard-switch'],
  ['tone', 'language'],
  ['language', 'language'],
  ['notifications', 'create-account'],
  ['keyboard-switch', 'keyboard-switch'],
] as const)('resumes %s at %s without replaying earlier content', async (step, expected) => {
  service.getProgress.mockResolvedValue({
    step,
    keyboardInstalled: false,
    permissionsGranted: { microphone: false, notifications: false },
  });
  service.hasAttemptedTrackingAuthorizationRequest.mockResolvedValue(true);
  await useOnboardingStore.getState().hydrate();
  expect(useOnboardingStore.getState()).toMatchObject({
    currentStep: expected,
    hydrated: true,
    finished: false,
    trackingAuthorizationRequestAttempted: true,
  });
});

it('marks tracking permission attempted only after its marker is saved', async () => {
  service.markTrackingAuthorizationRequestAttempted.mockRejectedValueOnce(
    new Error('Storage unavailable'),
  );
  await expect(
    useOnboardingStore.getState().markTrackingAuthorizationRequestAttempted(),
  ).rejects.toThrow();
  expect(useOnboardingStore.getState().trackingAuthorizationRequestAttempted).toBe(false);
  await useOnboardingStore.getState().markTrackingAuthorizationRequestAttempted();
  expect(useOnboardingStore.getState().trackingAuthorizationRequestAttempted).toBe(true);
});

it('does not leave a step when persisting the transition fails', async () => {
  service.setProgress.mockRejectedValueOnce(new Error('Keychain unavailable'));
  await expect(useOnboardingStore.getState().goNext('welcome')).rejects.toThrow();
  expect(useOnboardingStore.getState().currentStep).toBe('welcome');
  await useOnboardingStore.getState().goNext('welcome');
  expect(useOnboardingStore.getState().currentStep).toBe('microphone');
});

it('routes Cloud through create-account, tracking-permission, and paywall before finishing', async () => {
  await useOnboardingStore.getState().goToStep('privacy-mode');
  await useOnboardingStore.getState().chooseMode('cloud', 'privacy-mode');
  expect(useOnboardingStore.getState().currentStep).toBe('create-account');

  await useOnboardingStore.getState().goNext('create-account');
  expect(useOnboardingStore.getState().currentStep).toBe('tracking-permission');

  await useOnboardingStore.getState().goNext('tracking-permission');
  expect(useOnboardingStore.getState().currentStep).toBe('paywall');
  expect(useOnboardingStore.getState().finished).toBe(false);

  await useOnboardingStore.getState().goNext('paywall');
  expect(useOnboardingStore.getState().finished).toBe(true);
  expect(service.completeOnboarding).toHaveBeenCalledTimes(1);
});

it('routes Local through private-download, create-account, and tracking-permission without a paywall', async () => {
  await useOnboardingStore.getState().goToStep('privacy-mode');
  await useOnboardingStore.getState().chooseMode('private', 'privacy-mode');
  expect(useOnboardingStore.getState().currentStep).toBe('private-download');

  await useOnboardingStore.getState().goBack('private-download');
  expect(useOnboardingStore.getState().currentStep).toBe('privacy-mode');

  await useOnboardingStore.getState().chooseMode('private', 'privacy-mode');
  await useOnboardingStore.getState().goNext('private-download');
  expect(useOnboardingStore.getState().currentStep).toBe('create-account');

  await useOnboardingStore.getState().goNext('create-account');
  expect(useOnboardingStore.getState().currentStep).toBe('tracking-permission');

  await useOnboardingStore.getState().goNext('tracking-permission');
  expect(useOnboardingStore.getState().finished).toBe(true);
  expect(service.completeOnboarding).toHaveBeenCalledTimes(1);
});

it('fast-tracks returning users who sign in from Welcome through per-device permissions only', async () => {
  await useOnboardingStore.getState().startReturningUserFastTrack();
  expect(useOnboardingStore.getState()).toMatchObject({
    returningUser: true,
    currentStep: 'microphone',
  });

  await useOnboardingStore.getState().goNext('microphone');
  expect(useOnboardingStore.getState().currentStep).toBe('keyboard-intro');

  await useOnboardingStore.getState().goNext('keyboard-intro');
  expect(useOnboardingStore.getState().currentStep).toBe('keyboard-switch');

  await useOnboardingStore.getState().goNext('keyboard-switch');
  expect(useOnboardingStore.getState().finished).toBe(true);
  expect(logTutorialCompletion).toHaveBeenCalledTimes(1);
  expect(service.completeOnboarding).toHaveBeenCalledTimes(1);
});

it('skips keyboard switch and lands on voice-agent when keyboard setup is deferred', async () => {
  await useOnboardingStore.getState().goToStep('keyboard-intro');
  await useOnboardingStore.getState().skipKeyboardSetup('keyboard-intro');
  expect(useOnboardingStore.getState()).toMatchObject({
    keyboardSkipped: true,
    currentStep: 'voice-agent',
  });
  expect(getOnboardingRoute('cloud', { keyboardSkipped: true })).not.toContain('keyboard-switch');

  await useOnboardingStore.getState().goBack('voice-agent');
  expect(useOnboardingStore.getState().currentStep).toBe('keyboard-intro');
});

it('finishes immediately when a returning user skips keyboard setup', async () => {
  await useOnboardingStore.getState().startReturningUserFastTrack();
  await useOnboardingStore.getState().goNext('microphone');
  await useOnboardingStore.getState().skipKeyboardSetup('keyboard-intro');
  expect(useOnboardingStore.getState().finished).toBe(true);
  expect(service.completeOnboarding).toHaveBeenCalledTimes(1);
});

it('counts every post-Welcome step honestly without a false summit', () => {
  expect(getStepProgress('welcome')).toBeUndefined();
  expect(getStepProgress('microphone', { mode: 'cloud' })).toEqual({ current: 1, total: 9 });
  expect(getStepProgress('voice-agent', { mode: 'cloud' })).toEqual({ current: 4, total: 9 });
  expect(getStepProgress('language', { mode: 'cloud' })).toEqual({ current: 5, total: 9 });
  expect(getStepProgress('privacy-mode', { mode: 'cloud' })).toEqual({ current: 6, total: 9 });
  expect(getStepProgress('paywall', { mode: 'cloud' })).toEqual({ current: 9, total: 9 });
  expect(getStepProgress('microphone', { returningUser: true })).toEqual({ current: 1, total: 3 });
  expect(getStepProgress('keyboard-switch', { returningUser: true })).toEqual({
    current: 3,
    total: 3,
  });
});

it('logs tutorial completion once when leaving voice-agent', async () => {
  await useOnboardingStore.getState().goToStep('voice-agent');
  await useOnboardingStore.getState().goNext('voice-agent');
  expect(useOnboardingStore.getState().currentStep).toBe('language');
  expect(logTutorialCompletion).toHaveBeenCalledTimes(1);

  await useOnboardingStore.getState().goBack('language');
  await useOnboardingStore.getState().goNext('voice-agent');
  expect(logTutorialCompletion).toHaveBeenCalledTimes(1);
});

it('does not restart completed installs', async () => {
  service.isOnboardingComplete.mockResolvedValue(true);
  await useOnboardingStore.getState().hydrate();
  expect(useOnboardingStore.getState().finished).toBe(true);
  expect(service.getProgress).not.toHaveBeenCalled();
});

it('preserves a legacy local download across upgrade', async () => {
  service.getProgress.mockResolvedValue({
    version: 3,
    step: 'private-download',
    keyboardInstalled: true,
    permissionsGranted: { microphone: true, notifications: false },
  });
  await useOnboardingStore.getState().hydrate();
  expect(useOnboardingStore.getState()).toMatchObject({
    currentStep: 'private-download',
    selectedMode: 'private',
    paywallHandled: false,
  });
});

it('preserves the tracking request marker when resetting setup', async () => {
  useOnboardingStore.setState({
    finished: true,
    paywallHandled: true,
    selectedMode: 'private',
    returningUser: true,
    keyboardSkipped: true,
    trackingAuthorizationRequestAttempted: true,
  });
  await useOnboardingStore.getState().reset();
  expect(useOnboardingStore.getState()).toMatchObject({
    currentStep: 'welcome',
    finished: false,
    selectedMode: null,
    paywallHandled: false,
    returningUser: false,
    keyboardSkipped: false,
    trackingAuthorizationRequestAttempted: true,
  });
});

it('marks a reset setup as a replay, across a relaunch', async () => {
  useOnboardingStore.setState({ finished: true });
  await useOnboardingStore.getState().reset();
  expect(useOnboardingStore.getState().replaying).toBe(true);

  service.getProgress.mockResolvedValue(service.setProgress.mock.calls.at(-1)![0]);
  useOnboardingStore.setState(useOnboardingStore.getInitialState());
  await useOnboardingStore.getState().hydrate();
  expect(useOnboardingStore.getState()).toMatchObject({
    currentStep: 'welcome',
    replaying: true,
  });
});

it('skips keyboard-only steps on Android and skips already-granted mic on Back', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  try {
    service.getProgress.mockResolvedValue({
      step: 'voice-agent',
      keyboardInstalled: false,
      permissionsGranted: { microphone: true, notifications: false },
    });
    await useOnboardingStore.getState().hydrate();
    expect(useOnboardingStore.getState().currentStep).toBe('language');
    await useOnboardingStore.getState().goBack('language');
    // Microphone is already granted, so goBack skips it to avoid a boomerang loop.
    expect(useOnboardingStore.getState().currentStep).toBe('welcome');
    await useOnboardingStore.getState().goNext('welcome');
    await useOnboardingStore.getState().goNext('microphone');
    expect(useOnboardingStore.getState().currentStep).toBe('language');
    expect(getStepProgress('language', { mode: 'cloud' })).toEqual({ current: 2, total: 6 });
    expect(logTutorialCompletion).toHaveBeenCalledTimes(1);
  } finally {
    jest.restoreAllMocks();
  }
});

it('clears returningUser when navigating back to Welcome and keyboardSkipped on Back to keyboard-intro', async () => {
  await useOnboardingStore.getState().startReturningUserFastTrack();
  await useOnboardingStore.getState().goBack('microphone');
  expect(useOnboardingStore.getState()).toMatchObject({
    currentStep: 'welcome',
    returningUser: false,
  });

  await useOnboardingStore.getState().goToStep('keyboard-intro');
  await useOnboardingStore.getState().skipKeyboardSetup('keyboard-intro');
  expect(useOnboardingStore.getState().keyboardSkipped).toBe(true);
  await useOnboardingStore.getState().goBack('voice-agent');
  expect(useOnboardingStore.getState()).toMatchObject({
    currentStep: 'keyboard-intro',
    keyboardSkipped: false,
  });
});

it('migrates legacy v1/v2 paywall and create-account without skipping signup or duplicating paywall', async () => {
  service.getProgress.mockResolvedValue({
    version: 2,
    step: 'paywall',
    keyboardInstalled: true,
    permissionsGranted: { microphone: true, notifications: false },
  });
  await useOnboardingStore.getState().hydrate();
  expect(useOnboardingStore.getState()).toMatchObject({
    currentStep: 'create-account',
    paywallHandled: false,
  });

  service.getProgress.mockResolvedValue({
    version: 2,
    step: 'create-account',
    keyboardInstalled: true,
    permissionsGranted: { microphone: true, notifications: false },
  });
  useOnboardingStore.setState(useOnboardingStore.getInitialState());
  await useOnboardingStore.getState().hydrate();
  expect(useOnboardingStore.getState()).toMatchObject({
    currentStep: 'create-account',
    paywallHandled: true,
    tutorialCompleted: true,
  });

  service.getProgress.mockResolvedValue({
    version: 3,
    step: 'graduation',
    selectedMode: 'private',
    keyboardInstalled: true,
    permissionsGranted: { microphone: true, notifications: false },
  });
  useOnboardingStore.setState(useOnboardingStore.getInitialState());
  await useOnboardingStore.getState().hydrate();
  expect(useOnboardingStore.getState()).toMatchObject({
    currentStep: 'tracking-permission',
    tutorialCompleted: true,
  });
});

it('does not corrupt returning-user state or log tutorial when finish fails on skipKeyboardSetup', async () => {
  await useOnboardingStore.getState().startReturningUserFastTrack();
  await useOnboardingStore.getState().goNext('microphone');
  service.completeOnboarding.mockRejectedValueOnce(new Error('Keychain unavailable'));

  await expect(useOnboardingStore.getState().skipKeyboardSetup('keyboard-intro')).rejects.toThrow();
  expect(useOnboardingStore.getState()).toMatchObject({
    currentStep: 'keyboard-intro',
    keyboardSkipped: false,
    finished: false,
  });
  expect(logTutorialCompletion).not.toHaveBeenCalled();
});

it('skips already-satisfied mic and keyboard-intro steps on Back during replay to prevent boomerang loops', async () => {
  useOnboardingStore.setState({
    hydrated: true,
    finished: false,
    replaying: true,
    currentStep: 'keyboard-switch',
    keyboardInstalled: true,
    permissionsGranted: { microphone: true, notifications: false },
  });

  await useOnboardingStore.getState().goBack('keyboard-switch');
  expect(useOnboardingStore.getState().currentStep).toBe('welcome');
});

it('returns to keyboard-switch with keyboardSkipped cleared when going Back from voice-agent after skipping switch', async () => {
  useOnboardingStore.setState({
    hydrated: true,
    finished: false,
    currentStep: 'voice-agent',
    keyboardInstalled: true,
    keyboardSkipped: true,
    permissionsGranted: { microphone: true, notifications: false },
  });

  await useOnboardingStore.getState().goBack('voice-agent');
  expect(useOnboardingStore.getState()).toMatchObject({
    currentStep: 'keyboard-switch',
    keyboardSkipped: false,
  });
});

it('advances from keyboard-intro to keyboard-switch even if keyboardSkipped was previously set', async () => {
  useOnboardingStore.setState({
    hydrated: true,
    finished: false,
    currentStep: 'keyboard-intro',
    keyboardSkipped: true,
  });

  await useOnboardingStore.getState().goNext('keyboard-intro');
  expect(useOnboardingStore.getState()).toMatchObject({
    currentStep: 'keyboard-switch',
    keyboardSkipped: false,
  });
});
