import { useRef, useState, type ReactElement, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button } from '@/components/ui/Button';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { iosColor } from '@/config/colors';
import { describeOnboardingError } from '@/lib/onboardingErrors';
import { readableColumn } from '@/components/ui/readableColumn';

interface OnboardingShellProps {
  progress?: { current: number; total: number };
  onSkip?: () => void | Promise<unknown>;
  onBack?: () => void | Promise<unknown>;
  /** Shows a question-mark button in the top-right for steps a user can get stuck on. */
  onHelp?: () => void;
  /** Label for the top-right dismiss affordance. Onboarding steps skip ahead;
   * standalone screens that reuse this shell close instead. */
  skipLabel?: string;
  title: string;
  titleAccent?: string;
  /** Optional custom title node — overrides the default text rendering so a
   * step can mix icons / images inline with its heading. */
  titleNode?: ReactNode;
  subtitle?: string;
  ctaLabel?: string;
  ctaDisabled?: boolean;
  /** Runs when the user taps the button while it is disabled, to say why it is. */
  onDisabledCtaPress?: () => void;
  ctaLoading?: boolean;
  onCta?: () => void | Promise<unknown>;
  secondaryCtaLabel?: string;
  onSecondaryCta?: () => void | Promise<unknown>;
  secondaryCtaVariant?: 'link' | 'card';
  /** Optional custom footer content rendered below (or instead of) the standard buttons. */
  footerNote?: ReactNode;
  children?: ReactNode;
}

type OnboardingAction = 'primary' | 'secondary' | 'back' | 'skip';

export function OnboardingShell({
  progress,
  onSkip,
  onBack,
  onHelp,
  skipLabel = 'Skip',
  title,
  titleAccent,
  titleNode,
  subtitle,
  ctaLabel,
  ctaDisabled,
  onDisabledCtaPress,
  ctaLoading,
  onCta,
  secondaryCtaLabel,
  onSecondaryCta,
  secondaryCtaVariant = 'link',
  footerNote,
  children,
}: OnboardingShellProps): ReactElement {
  const inFlight = useRef(false);
  const failedAction = useRef<OnboardingAction | null>(null);
  const [busyAction, setBusyAction] = useState<OnboardingAction | null>(null);
  const busy = busyAction !== null;
  const [error, setError] = useState<string | null>(null);
  const run = async (actionName: OnboardingAction): Promise<void> => {
    if (inFlight.current) return;
    const action = { primary: onCta, secondary: onSecondaryCta, back: onBack, skip: onSkip }[
      actionName
    ];
    if (!action) return;
    inFlight.current = true;
    setBusyAction(actionName);
    setError(null);
    try {
      await action();
    } catch (cause) {
      failedAction.current = actionName;
      setError(describeOnboardingError(cause, 'Could not save your progress. Try again.'));
    } finally {
      inFlight.current = false;
      setBusyAction(null);
    }
  };

  const progressPercent =
    progress && progress.total > 0
      ? Math.min(100, Math.max(0, Math.round((progress.current / progress.total) * 100)))
      : null;

  const hasFooter = Boolean(error || (ctaLabel && onCta) || (secondaryCtaLabel && onSecondaryCta) || footerNote);

  return (
    <SafeAreaView className="flex-1 bg-systemBackground" edges={['top', 'bottom', 'left', 'right']}>
      <View className="flex-1" style={readableColumn}>
        <View className="min-h-[40px] flex-row items-center justify-between px-6 pt-2">
          {onBack ? (
            <Pressable
              onPress={() => run('back')}
              disabled={busy}
              hitSlop={12}
              accessibilityRole="button"
              accessibilityLabel="Back"
              className="mr-4 py-2"
            >
              <SystemIcon
                name="chevron.left"
                mdName="ChevronLeft"
                size={20}
                color="secondaryLabel"
              />
            </Pressable>
          ) : null}
          <View className={onHelp || onSkip ? 'flex-1 pr-4' : 'flex-1'}>
            {progress && progressPercent !== null ? (
              <View
                accessibilityRole="progressbar"
                accessibilityLabel={`Step ${progress.current} of ${progress.total}`}
                accessibilityValue={{ min: 0, max: progress.total, now: progress.current }}
                className="h-1 w-full overflow-hidden rounded-full bg-tertiarySystemFill"
              >
                <View
                  className="h-full rounded-full bg-primary"
                  style={{ width: `${progressPercent}%` }}
                />
              </View>
            ) : null}
          </View>
          {onHelp ? (
            <Pressable
              onPress={onHelp}
              hitSlop={12}
              accessibilityRole="button"
              accessibilityLabel="Help"
              className={onSkip ? 'mr-4' : undefined}
            >
              <SystemIcon
                name="questionmark.circle"
                mdName="CircleHelp"
                size={22}
                color="secondaryLabel"
              />
            </Pressable>
          ) : null}
          {onSkip ? (
            <Pressable
              onPress={() => run('skip')}
              disabled={busy}
              hitSlop={12}
              accessibilityRole="button"
            >
              <Text className="text-[15px] font-medium text-secondaryLabel">{skipLabel}</Text>
            </Pressable>
          ) : null}
        </View>

        <View className="flex-1 px-6 pt-6">
          {titleNode ?? (
            <Text
              accessibilityRole="header"
              className="text-[30px] font-medium leading-[36px] text-label"
            >
              {renderTitle(title, titleAccent)}
            </Text>
          )}
          {subtitle ? (
            <Text className="mt-2 text-[16px] leading-[21px] text-secondaryLabel">{subtitle}</Text>
          ) : null}

          <View className="mt-5 flex-1">{children}</View>
        </View>

        {hasFooter ? (
          <View className="px-6 pb-4">
            {error ? (
              <View className="mb-3 flex-row items-center gap-3">
                <Text accessibilityRole="alert" className="flex-1 text-[14px] text-systemRed">
                  {error}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  disabled={busy || (failedAction.current === 'primary' && ctaDisabled)}
                  hitSlop={12}
                  onPress={() => {
                    if (failedAction.current) run(failedAction.current);
                  }}
                >
                  <Text className="text-[15px] font-medium text-primary">Retry</Text>
                </Pressable>
              </View>
            ) : null}
            {ctaLabel && onCta ? (
              /* A disabled button takes no touches, so this wrapper catches the tap on it. */
              <Pressable
                accessible={false}
                disabled={!ctaDisabled || busy || !onDisabledCtaPress}
                onPress={onDisabledCtaPress}
              >
                <Button
                  onPress={() => run('primary')}
                  disabled={ctaDisabled || busy}
                  loading={ctaLoading || busyAction === 'primary'}
                  size="lg"
                >
                  {ctaLabel}
                </Button>
              </Pressable>
            ) : null}
            {secondaryCtaLabel && onSecondaryCta ? (
              secondaryCtaVariant === 'card' ? (
                <Pressable
                  onPress={() => run('secondary')}
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityState={{ busy: busyAction === 'secondary', disabled: busy }}
                  className="mt-3 flex-row items-center justify-center gap-2 rounded-full border border-separator bg-secondarySystemGroupedBackground py-4 active:opacity-80"
                >
                  {busyAction === 'secondary' ? (
                    <ActivityIndicator size="small" color={iosColor('label')} />
                  ) : null}
                  <Text className="text-[16px] font-semibold text-label">{secondaryCtaLabel}</Text>
                </Pressable>
              ) : (
                <Pressable
                  onPress={() => run('secondary')}
                  disabled={busy}
                  className="mt-3 flex-row items-center justify-center gap-2 py-2"
                  accessibilityRole="button"
                  accessibilityState={{ busy: busyAction === 'secondary', disabled: busy }}
                >
                  {busyAction === 'secondary' ? (
                    <ActivityIndicator size="small" color={iosColor('secondaryLabel')} />
                  ) : null}
                  <Text className="text-[15px] font-medium text-secondaryLabel">
                    {secondaryCtaLabel}
                  </Text>
                </Pressable>
              )
            ) : null}
            {footerNote}
          </View>
        ) : null}
      </View>
    </SafeAreaView>
  );
}

function renderTitle(title: string, accent: string | undefined): ReactNode {
  if (!accent) return title;
  const idx = title.indexOf(accent);
  if (idx === -1) return title;
  return (
    <>
      {title.slice(0, idx)}
      <Text className="text-primary">{accent}</Text>
      {title.slice(idx + accent.length)}
    </>
  );
}
