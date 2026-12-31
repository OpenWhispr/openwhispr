import '../global.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, useColorScheme, type ColorSchemeName } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { Stack, router, useSegments, type Href } from 'expo-router';
import { ThemeProvider, DarkTheme, DefaultTheme, type Theme } from 'expo-router/react-navigation';
import { StatusBar } from 'expo-status-bar';
import * as SplashScreen from 'expo-splash-screen';
import { DARK_TOKENS, LIGHT_CANVAS, LIGHT_TOKENS } from '@/config/colors';
import { applyAppearancePreference } from '@/lib/appearance';
import { useFonts } from 'expo-font';
import {
  SpaceGrotesk_400Regular,
  SpaceGrotesk_500Medium,
  SpaceGrotesk_600SemiBold,
  SpaceGrotesk_700Bold,
} from '@expo-google-fonts/space-grotesk';
import { useAuthStore } from '@/store/useAuthStore';
import { startCalendarAccountObserver } from '@/store/useGoogleCalendarStore';
import { useConfigStore } from '@/store/useConfigStore';
import { startRetiredPromptSweep } from '@/store/useCustomPromptsStore';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import { useUsageStore } from '@/store/useUsageStore';
import { resolveResumeAction } from '@/lib/appResume';
import { navigateHome } from '@/lib/navigateHome';
import { consumeRecoveryDeepLink } from '@/store/useKeyboardRecoveryStore';
import AuthScreen from '@/screens/AuthScreen';
import { OnboardingFlow } from '@/screens/onboarding/OnboardingFlow';
import { AnimatedSplash } from '@/components/features/AnimatedSplash';
import { useKeyboardHandoff } from '@/hooks/useKeyboardHandoff';
import { useRevenueCatIdentity } from '@/hooks/useRevenueCatIdentity';
import { useAffiliateAttribution } from '@/hooks/useAffiliateAttribution';
import { useAnonymousOnboardingSession } from '@/hooks/useAnonymousOnboardingSession';
import { useGuestPrivateMode } from '@/hooks/useGuestPrivateMode';
import { runMigrations } from '@/db/migrate';
import { initSentry, Sentry } from '@/lib/sentry';
import {
  initAppsFlyer,
  recheckAppsFlyerTrackingAuthorization,
  refreshAppsFlyerTrackingAuthorization,
} from '@/lib/appsflyer';
import { initSyncTriggers } from '@/sync/syncEngine';
import { initProductEvents } from '@/lib/productEvents';
import { initDictationMilestone } from '@/lib/dictationMilestone';
import { getCachedSession, type CachedSession } from '@/lib/authClient';
import { PermissionAlertMount } from '@/components/ui/PermissionAlert';
import { MeetingInProgressBar } from '@/components/notes/MeetingInProgressBar';
import { MeetingSessionProvider } from '@/components/notes/MeetingSessionProvider';
import { startKeyboardToneSync } from '@/lib/keyboardToneSync';
import { startKeyboardTranslationSync } from '@/lib/keyboardTranslationSync';
import { startKeyboardAgentSync } from '@/lib/keyboardAgentSync';
import { startKeyboardCredentialSync } from '@/lib/keyboardCredentialSync';
import { startKeyboardDirectSync } from '@/lib/keyboardDirectSync';
import { startKeyboardTypingSync } from '@/lib/keyboardTypingSync';
import { startKeyboardDirectOutbox } from '@/lib/keyboardDirectOutbox';
import {
  isConfigHydrated,
  startSharedCallImportOutbox,
  startSharedCallImportOwnerSync,
} from '@/lib/sharedCallImport';
import { consumePendingSharedImportId } from '@/lib/sharedCallImportLink';
import { startKeyboardFullAccessProbe } from '@/lib/keyboardFullAccessProbe';
import { OpenWhisprSuperwallProvider } from '@/components/superwall/OpenWhisprSuperwallProvider';
import { eraseProviderCredentialsFromPreviousInstall } from '@/services/providers/ProviderCredentials';
import { useHorizontalSafeAreaStyle } from '@/components/ui/horizontalSafeArea';

initSentry();
initAppsFlyer();
initDictationMilestone();
runMigrations();

SplashScreen.preventAutoHideAsync().catch(() => {});

function RootLayout() {
  const [keyboardStartup, setKeyboardStartup] = useState<{
    ready: boolean;
    session: CachedSession | null;
  }>({ ready: false, session: null });
  useKeyboardHandoff(keyboardStartup.ready, keyboardStartup.session);
  useRevenueCatIdentity();
  useAnonymousOnboardingSession();
  useAffiliateAttribution();
  useGuestPrivateMode();

  const [fontsLoaded] = useFonts({
    SpaceGrotesk_400Regular,
    SpaceGrotesk_500Medium,
    SpaceGrotesk_600SemiBold,
    SpaceGrotesk_700Bold,
  });

  const colorScheme = useColorScheme();
  const appearance = useConfigStore((state) => state.config?.appearance);
  const configHydrated = useConfigStore((state) => state.hydrated);
  const initialize = useAuthStore((state) => state.initialize);
  const isInitialized = useAuthStore((state) => state.isInitialized);
  const user = useAuthStore((state) => state.user);
  const isGuest = useAuthStore((state) => state.isGuest);
  const loadConfig = useConfigStore((state) => state.loadConfig);
  const hydrateOnboarding = useOnboardingStore((state) => state.hydrate);
  const onboardingHydrated = useOnboardingStore((state) => state.hydrated);
  const onboardingFinished = useOnboardingStore((state) => state.finished);
  const [showSplash, setShowSplash] = useState(true);

  // The splash covers cold-start work (JS init, migrations, fonts, auth). Dismiss
  // it the moment a real screen can render rather than on a fixed timer — the same
  // gate renderInner uses to stop returning null.
  const appReady = isInitialized && onboardingHydrated && fontsLoaded;

  // Live snapshot of the active route so the post-auth effect can tell when
  // Home is already on top. Segments include group names, so Home reads as
  // ['(tabs)', '(record)'].
  const segments = useSegments() as string[];
  const homeRouteRef = useRef({ inTabs: false, onHome: false, onImportCall: false });
  homeRouteRef.current = {
    inTabs: segments[0] === '(tabs)',
    onHome: segments[0] === '(tabs)' && segments[1] === '(record)',
    onImportCall: segments[0] === 'import-call',
  };

  useEffect(() => {
    if (!configHydrated) return;
    applyAppearancePreference(appearance);
  }, [configHydrated, appearance]);

  useEffect(() => startCalendarAccountObserver(), []);

  useEffect(() => {
    let mounted = true;
    const cachedSession = getCachedSession();
    initialize();
    // Restore local capture state before starting, independently of auth's network request.
    Promise.allSettled([loadConfig(), hydrateOnboarding(), cachedSession]).then((results) => {
      if (!mounted) return;
      const session = results[2];
      setKeyboardStartup({
        ready: true,
        session: session.status === 'fulfilled' ? session.value : null,
      });
    });
    startRetiredPromptSweep();
    // A failure leaves the install unmarked, so the next key access retries the erase.
    eraseProviderCredentialsFromPreviousInstall().catch(() => undefined);
    return () => {
      mounted = false;
    };
  }, [initialize, loadConfig, hydrateOnboarding]);

  useEffect(() => {
    let started = false;
    let stopTone: (() => void) | undefined;
    let stopTranslation: (() => void) | undefined;
    let stopAgent: (() => void) | undefined;
    let stopDirect: (() => void) | undefined;
    let stopTyping: (() => void) | undefined;
    let stopFullAccessProbe: (() => void) | undefined;
    // Waits for config to hydrate so the probe's Sentry events respect the
    // user's Usage Analytics preference rather than the pre-hydration default.
    const startIfHydrated = (state: { config: unknown; isLoading: boolean }): void => {
      if (started) return;
      if (state.config !== null && !state.isLoading) {
        started = true;
        stopTone = startKeyboardToneSync();
        stopTranslation = startKeyboardTranslationSync();
        stopAgent = startKeyboardAgentSync();
        stopDirect = startKeyboardDirectSync();
        stopTyping = startKeyboardTypingSync();
        stopFullAccessProbe = startKeyboardFullAccessProbe();
      }
    };

    startIfHydrated(useConfigStore.getState());
    const unsubscribe = useConfigStore.subscribe(startIfHydrated);
    return () => {
      unsubscribe();
      stopTone?.();
      stopTranslation?.();
      stopAgent?.();
      stopDirect?.();
      stopTyping?.();
      stopFullAccessProbe?.();
    };
  }, []);

  useEffect(() => {
    initSyncTriggers();
    initProductEvents();
  }, []);

  // Keeps the keyboard's copy of the session in step with sign-in, sign-out and account changes.
  useEffect(() => startKeyboardCredentialSync(), []);

  // Brings dictations the keyboard finished on its own into History.
  useEffect(() => startKeyboardDirectOutbox(), []);

  // Keeps the Share Extension's owner stamp aligned with the signed-in account or guest session.
  useEffect(() => startSharedCallImportOwnerSync(), []);

  // Picks up call recordings staged by the iOS Share Extension once config (Private vs. Cloud) is hydrated.
  useEffect(() => {
    if (!isInitialized || !onboardingFinished || (!user && !isGuest)) return;
    let stopOutbox: (() => void) | undefined;
    const startIfHydrated = (): void => {
      if (stopOutbox || !isConfigHydrated()) return;
      stopOutbox = startSharedCallImportOutbox();
    };
    startIfHydrated();
    const unsubscribe = useConfigStore.subscribe(startIfHydrated);
    return () => {
      unsubscribe();
      stopOutbox?.();
    };
  }, [isInitialized, onboardingFinished, user, isGuest]);

  // After an interactive sign-in (AuthScreen was shown, then auth completed),
  // land on home instead of restoring the route that was active before — e.g. the
  // Account screen the user signed in from. Cold launches and finishing onboarding
  // are anchored to home by app/index.tsx; this guard covers only the in-memory
  // remount after AuthScreen, which that "/" anchor can't reach. Skipped during
  // onboarding: the Stack isn't mounted there, and the brief signed-out window
  // before the anonymous session lands would otherwise look like a sign-in.
  const showedAuthRef = useRef(false);
  const showedOnboardingRef = useRef(false);
  useEffect(() => {
    if (!appReady) return;
    if (!onboardingFinished) {
      showedOnboardingRef.current = true;
      return;
    }
    if (!user && !isGuest) {
      showedAuthRef.current = true;
      return;
    }
    const returningFromAuth = showedAuthRef.current;
    const returningFromOnboarding = showedOnboardingRef.current;
    if (returningFromAuth || returningFromOnboarding) {
      showedAuthRef.current = false;
      showedOnboardingRef.current = false;
      // A Full Access recovery or call-import deep link that arrived while OnboardingFlow or
      // AuthScreen was covering the navigator had nowhere to land — route there now.
      if (returningFromAuth && consumeRecoveryDeepLink()) {
        consumePendingSharedImportId();
        router.replace('/keyboard-full-access');
      } else {
        const pendingImportId = consumePendingSharedImportId();
        if (pendingImportId !== null) {
          router.replace(
            (pendingImportId
              ? `/import-call?id=${encodeURIComponent(pendingImportId)}`
              : '/import-call') as Href,
          );
        } else if (
          returningFromAuth &&
          !homeRouteRef.current.onHome &&
          !homeRouteRef.current.onImportCall
        ) {
          navigateHome(homeRouteRef.current.inTabs);
        }
      }
    }
  }, [appReady, onboardingFinished, user, isGuest]);

  // Keep the current screen in place on warm resume (background→foreground),
  // refreshing ATT and any in-flight billing session. Tracking an actual
  // 'background' first keeps transient 'inactive' flickers (control center,
  // notifications, StoreKit/Face ID sheets) to a lightweight ATT recheck.
  useEffect(() => {
    let backgrounded = false;
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        backgrounded = true;
        return;
      }
      const reportAttError = (error: unknown): void => {
        Sentry.captureException(error);
      };
      if (state === 'active' && !backgrounded) {
        // An inactive return (the StoreKit sheet, Face ID, or a paywall's own
        // tracking prompt) re-reads ATT without the stop and pending window of a
        // full refresh, so a purchase completing right now keeps its link.
        recheckAppsFlyerTrackingAuthorization().catch(reportAttError);
      }
      if (state === 'active' && backgrounded) {
        backgrounded = false;
        // ATT can change in iOS Settings while the app is backgrounded. Reapply
        // that system decision before allowing any further attribution events.
        refreshAppsFlyerTrackingAuthorization().catch(reportAttError);
        const { refreshUsage } = resolveResumeAction();
        if (refreshUsage) {
          const usageStore = useUsageStore.getState();
          usageStore.endBillingSession();
          usageStore.load(true);
        }
      }
    });
    return () => sub.remove();
  }, []);

  const renderInner = () => {
    if (!appReady) return null;
    // Onboarding runs before any auth gate: it ends with its own paywall and
    // account step, so asking for an account up front would defeat the point.
    // Once onboarding is done, an explicit sign-out still lands on AuthScreen.
    if (!onboardingFinished) return <OnboardingFlow />;
    if (!user && !isGuest) return <AuthScreen />;
    return <RootStack colorScheme={colorScheme} />;
  };

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <OpenWhisprSuperwallProvider>
        <SafeAreaProvider>
          <StatusBar style={colorScheme === 'dark' ? 'light' : 'dark'} />
          {/* Above the auth and onboarding switch, so a sign-out never unmounts a meeting. */}
          <MeetingSessionProvider>
            {renderInner()}
            <MeetingInProgressBar />
          </MeetingSessionProvider>
        </SafeAreaProvider>
        <PermissionAlertMount />
        {showSplash && <AnimatedSplash appReady={appReady} onFinish={() => setShowSplash(false)} />}
      </OpenWhisprSuperwallProvider>
    </GestureHandlerRootView>
  );
}

function buildNavigationTheme(isDark: boolean): Theme {
  const base = isDark ? DarkTheme : DefaultTheme;
  const tokens = isDark ? DARK_TOKENS : LIGHT_TOKENS;
  return {
    ...base,
    dark: isDark,
    fonts: base?.fonts,
    colors: {
      ...base?.colors,
      primary: tokens.brandSolid,
      background: isDark ? DARK_TOKENS.surfaceSecondary : LIGHT_CANVAS,
      card: tokens.surfacePrimary,
      text: tokens.textPrimary,
      border: tokens.borderDefault,
      notification: tokens.redSolid,
    },
  };
}

/**
 * Every screen outside the tabs keeps its content out of the side safe areas. A child of the
 * root layout, so it reads the insets from the SafeAreaProvider the layout renders.
 */
export function RootStack({
  colorScheme,
}: {
  colorScheme: ColorSchemeName | null;
}): React.JSX.Element {
  const contentStyle = useHorizontalSafeAreaStyle();
  const isDark = colorScheme === 'dark';
  const navigationTheme = useMemo(() => buildNavigationTheme(isDark), [isDark]);
  return (
    <ThemeProvider value={navigationTheme}>
      <Stack screenOptions={{ headerShown: false, contentStyle }}>
        {/* Returning Home from outside the tabs replaces the root screen; suppress
            the default slide so reopening to Home doesn't animate as if navigating. */}
        <Stack.Screen name="index" options={{ animation: 'none' }} />
        {/* The native tab bar belongs in the side safe area (the Duo's outer display keeps it
            in the right-hand column), so the tabs pad their own stacks instead. */}
        <Stack.Screen name="(tabs)" options={{ animation: 'none', contentStyle: undefined }} />
        <Stack.Screen
          name="(account)"
          options={{
            contentStyle: undefined,
            animation: 'slide_from_right',
            gestureEnabled: true,
            // Prevents iOS 26+ full-screen pop from hijacking horizontal Tone slider drags when
            // keyboard-tone is opened directly as the root of (account); left-edge swipe still works.
            fullScreenGestureEnabled: false,
          }}
        />
        {/* Sign-in keeps its gradient edge to edge and insets its own content. */}
        <Stack.Screen
          name="auth"
          options={{
            contentStyle: undefined,
            presentation: 'modal',
            animation: 'slide_from_bottom',
            gestureEnabled: true,
          }}
        />
        {/* A self-contained recovery task with its own Close, not a drill-down —
            same modal shape as auth. OnboardingShell handles its own side safe areas. */}
        <Stack.Screen
          name="keyboard-full-access"
          options={{
            contentStyle: undefined,
            presentation: 'modal',
            animation: 'slide_from_bottom',
            gestureEnabled: true,
          }}
        />
        <Stack.Screen
          name="import-call"
          options={{
            contentStyle: undefined,
            animation: 'none',
          }}
        />
      </Stack>
    </ThemeProvider>
  );
}

export default Sentry.wrap(RootLayout);
