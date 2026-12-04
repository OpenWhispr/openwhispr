import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { hasOpenWhisprKeyboard } from '@/lib/keyboardPlatform';
import { useEffect } from 'react';
import {
  StyleSheet,
  useWindowDimensions,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import { AnimatedKeyboardPreview } from '@/components/onboarding/AnimatedKeyboardPreview';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { Text } from '@/components/ui/Text';

const WELCOME_VIDEO = require('../../../../assets/onboarding/videos/welcome-setup.mp4');
const WELCOME_VIDEO_ASPECT_RATIO = 720 / 630;
const WELCOME_VIDEO_START_DELAY_MS = 500;
// The video's share of the window height. Standard tall phones rarely reach it; shorter viewports
// like iPhone SE and the iPhone Duo's inner display (upright or sideways) would otherwise push
// the title and trust points off the screen.
const WELCOME_VIDEO_MAX_HEIGHT_SHARE = 0.42;

/** The widest the welcome video may be so its height stays within its share of the window. */
export function welcomeVideoMaxWidth(windowHeight: number): number {
  return Math.round(windowHeight * WELCOME_VIDEO_MAX_HEIGHT_SHARE * WELCOME_VIDEO_ASPECT_RATIO);
}
const TRUST_POINTS = [
  'No selling your data',
  'No advertising profile',
  'You control where processing happens',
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
  const subtitle = hasOpenWhisprKeyboard()
    ? 'Dictate naturally anywhere on iPhone. Emails, messages, notes and AI chats.'
    : 'Dictate naturally right in OpenWhispr. Notes, meetings, and voice drafts.';

  return (
    <OnboardingShell
      title="Security-first speech to text"
      titleAccent="Security-first"
      subtitle={subtitle}
      ctaLabel="Set up"
      onCta={goNext}
    >
      <View className="flex-1 justify-center gap-5">
        <WelcomeIntroVideo />
        <View className="gap-2">
          {TRUST_POINTS.map((point) => (
            <View key={point} className="flex-row items-center gap-2">
              <SystemIcon name="checkmark" mdName="Check" size={14} color="systemGreen" />
              <Text className="flex-1 text-[14px] leading-[19px] text-secondaryLabel">{point}</Text>
            </View>
          ))}
        </View>
      </View>
    </OnboardingShell>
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
