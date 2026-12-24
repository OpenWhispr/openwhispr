import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { useEffect, useRef, useState } from 'react';
import {
  Modal,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import { AnimatedKeyboardPreview } from '@/components/onboarding/AnimatedKeyboardPreview';
import { OpenWhisprMark } from '@/components/ui/OpenWhisprMark';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { Text } from '@/components/ui/Text';
import { useThemePalette } from '@/hooks/useThemePalette';
import AuthScreen from '@/screens/AuthScreen';
import { useAuthStore } from '@/store/useAuthStore';
import { useOnboardingStore } from '@/store/useOnboardingStore';

const WELCOME_VIDEO = require('../../../../assets/onboarding/videos/welcome-setup.mp4');
const WELCOME_VIDEO_ASPECT_RATIO = 720 / 630;
const WELCOME_VIDEO_START_DELAY_MS = 500;
// Keeps the brand header, video, trust points, and Sign-in CTA comfortably above the fold
// on shorter viewports like iPhone SE and the iPhone Duo inner screen.
const WELCOME_VIDEO_MAX_HEIGHT_SHARE = 0.34;

/** The widest the welcome video may be so its height stays within its share of the window. */
export function welcomeVideoMaxWidth(windowHeight: number): number {
  return Math.round(windowHeight * WELCOME_VIDEO_MAX_HEIGHT_SHARE * WELCOME_VIDEO_ASPECT_RATIO);
}

const TRUST_POINTS = [
  'No selling your data',
  'No advertising profile',
  'Cloud or 100% on-device — you choose',
];

type ExpoVideoModule = {
  VideoView: React.ComponentType<{
    player: unknown;
    nativeControls?: boolean;
    contentFit?: 'contain' | 'cover' | 'fill';
    allowsPictureInPicture?: boolean;
    style?: StyleProp<ViewStyle>;
  }>;
  useVideoPlayer: (
    source: unknown,
    setup: (player: { loop: boolean; muted: boolean; play: () => void; pause: () => void }) => void,
  ) => { play: () => void; pause: () => void };
};

let expoVideoModule: ExpoVideoModule | null | undefined;

function getExpoVideoModule(): ExpoVideoModule | null {
  if (expoVideoModule !== undefined) return expoVideoModule;

  try {
    expoVideoModule = require('expo-video') as ExpoVideoModule;
  } catch (error) {
    if (__DEV__) {
      console.warn(
        '[WelcomeStep] expo-video native module is unavailable. Rebuild the native app to enable the onboarding video.',
        (error as Error)?.message ?? error,
      );
    }
    expoVideoModule = null;
  }

  return expoVideoModule;
}

export function WelcomeStep() {
  const { goNext } = useOnboardingStep('welcome');
  const { palette } = useThemePalette();
  const startReturningUserFastTrack = useOnboardingStore((s) => s.startReturningUserFastTrack);
  const replaying = useOnboardingStore((s) => s.replaying);
  const user = useAuthStore((s) => s.user);
  const clearAuthError = useAuthStore((s) => s.clearError);
  const alreadySignedIn = Boolean(user && !user.isAnonymous);
  const [signInVisible, setSignInVisible] = useState(false);
  const fastTrackedRef = useRef(false);

  const closeSignIn = () => {
    setSignInVisible(false);
    clearAuthError?.();
  };

  // Returning users who sign in from Welcome skip new-user setup and fast-track through
  // per-device permissions (mic & keyboard) only.
  useEffect(() => {
    if (!signInVisible || fastTrackedRef.current) return;
    if (alreadySignedIn) {
      fastTrackedRef.current = true;
      setSignInVisible(false);
      void startReturningUserFastTrack().catch(() => {
        fastTrackedRef.current = false;
      });
    }
  }, [alreadySignedIn, signInVisible, startReturningUserFastTrack]);

  const titleNode = (
    <View>
      <View className="mb-3 flex-row items-center gap-2">
        <OpenWhisprMark size={26} color={palette.brandSolid} />
        <Text className="text-[17px] font-bold tracking-tight text-label">OpenWhispr</Text>
      </View>
      <Text
        accessibilityRole="header"
        className="text-[30px] font-medium leading-[36px] text-label"
      >
        <Text className="text-primary">Security-first</Text> speech to text
      </Text>
    </View>
  );

  return (
    <>
      <OnboardingShell
        title="Security-first speech to text"
        titleNode={titleNode}
        subtitle="Dictate 3× faster in any app, capture meeting notes, and chat with your ideas."
        ctaLabel="Get Started"
        onCta={alreadySignedIn && !replaying ? startReturningUserFastTrack : goNext}
        secondaryCtaLabel={alreadySignedIn ? undefined : 'Already have an account? Sign in'}
        onSecondaryCta={alreadySignedIn ? undefined : () => setSignInVisible(true)}
      >
        <ScrollView
          showsVerticalScrollIndicator={false}
          contentContainerClassName="flex-grow justify-center gap-4 pb-2"
        >
          <WelcomeIntroVideo />
          <View className="gap-2">
            {TRUST_POINTS.map((point) => (
              <View key={point} className="flex-row items-center gap-2">
                <SystemIcon name="checkmark" mdName="Check" size={14} color="systemGreen" />
                <Text className="flex-1 text-[14px] leading-[19px] text-secondaryLabel">
                  {point}
                </Text>
              </View>
            ))}
          </View>
        </ScrollView>
      </OnboardingShell>

      <Modal
        visible={signInVisible}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={closeSignIn}
      >
        <AuthScreen hideGuestContinue onClose={closeSignIn} />
      </Modal>
    </>
  );
}

function WelcomeIntroVideo() {
  const expoVideo = getExpoVideoModule();
  if (!expoVideo) {
    return (
      <View className="w-full items-center justify-center overflow-hidden rounded-lg">
        <AnimatedKeyboardPreview />
      </View>
    );
  }

  return <WelcomeIntroVideoPlayer expoVideo={expoVideo} />;
}

function WelcomeIntroVideoPlayer({ expoVideo }: { expoVideo: ExpoVideoModule }) {
  const { VideoView, useVideoPlayer } = expoVideo;
  const { height: windowHeight } = useWindowDimensions();
  const player = useVideoPlayer(WELCOME_VIDEO, (videoPlayer) => {
    videoPlayer.loop = true;
    videoPlayer.muted = true;
  });

  useEffect(() => {
    const startTimer = setTimeout(() => {
      try {
        player.play();
      } catch {
        // expo-video may dispose the native shared object before the timer fires.
      }
    }, WELCOME_VIDEO_START_DELAY_MS);

    return () => {
      clearTimeout(startTimer);
      try {
        player.pause();
      } catch {
        // expo-video may dispose the native shared object before React cleanup runs.
      }
    };
  }, [player]);

  return (
    <View
      className="w-full overflow-hidden rounded-lg"
      style={[styles.videoFrame, { maxWidth: welcomeVideoMaxWidth(windowHeight) }]}
    >
      <VideoView
        player={player}
        nativeControls={false}
        contentFit="cover"
        allowsPictureInPicture={false}
        style={styles.video}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  videoFrame: {
    alignSelf: 'center',
    aspectRatio: WELCOME_VIDEO_ASPECT_RATIO,
    shadowColor: '#000000',
    shadowOpacity: 0.08,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 2,
  },
  video: {
    flex: 1,
  },
});
