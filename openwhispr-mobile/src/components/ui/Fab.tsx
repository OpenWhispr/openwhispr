import { useEffect, useState } from 'react';
import { Animated as RNAnimated, Pressable, StyleSheet, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { useIsFocused } from 'expo-router/react-navigation';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { GlassContainer } from 'expo-glass-effect';
import { SystemIcon, type LucideIconName } from '@/components/ui/SystemIcon';
import { GradientGlassSurface } from '@/components/ui/GradientGlassSurface';
import { Glass } from '@/components/ui/Glass';
import { TAB_BAR_CLEARANCE } from '@/components/ui/tabBarClearance';
import { useReadableInset } from '@/components/ui/horizontalSafeArea';
import { BRAND } from '@/config/colors';
import { useThemePalette } from '@/hooks/useThemePalette';
import { usePressScale, useReducedMotionFlag } from '@/hooks/useMotion';
import { safeHaptics } from '@/lib/utils';

const SIZE = 56;
const MINI_SIZE = 44;
const MINI_ICON_SIZE = 22;
const MINI_GAP = 12;
const BOTTOM = TAB_BAR_CLEARANCE + 32;
const FAB_RIGHT = 20;
const MINI_INSET = (SIZE - MINI_SIZE) / 2;
const STAGGER = 0.18;

export const FAB_BOTTOM_PADDING = BOTTOM + SIZE + 16;

export type FabAction = {
  id: string;
  label: string;
  icon: string;
  mdIcon: LucideIconName;
};

type FabProps = {
  icon: string;
  mdIcon: LucideIconName;
  accessibilityLabel: string;
  onPress?: () => void;
  actions?: FabAction[];
  onActionPress?: (id: string) => void;
};

export function Fab({
  icon,
  mdIcon,
  accessibilityLabel,
  onPress,
  actions,
  onActionPress,
}: FabProps) {
  const isFocused = useIsFocused();
  // The readable column's edge plus the usual margin: 20 pt on a phone; on a wide
  // window (the iPhone Duo's inner display held sideways) it keeps the button by the
  // content and clear of the side tab bar.
  const right = FAB_RIGHT + useReadableInset();
  const hasMenu = (actions?.length ?? 0) > 0;
  const [open, setOpen] = useState(false);
  const [menuMounted, setMenuMounted] = useState(false);
  const reducedMotion = useReducedMotionFlag();
  const { scaleStyle, handlePressIn, handlePressOut } = usePressScale({ pressedScale: 0.92 });
  const progress = useSharedValue(0);

  useEffect(() => {
    if (reducedMotion) {
      progress.value = open ? 1 : 0;
      return;
    }
    progress.value = withTiming(open ? 1 : 0, {
      duration: open ? 230 : 160,
      easing: open ? Easing.out(Easing.cubic) : Easing.in(Easing.cubic),
    });
  }, [open, progress, reducedMotion]);

  useEffect(() => {
    if (open) {
      setMenuMounted(true);
      return;
    }
    if (reducedMotion) {
      setMenuMounted(false);
      return;
    }
    const timer = setTimeout(() => setMenuMounted(false), 170);
    return () => clearTimeout(timer);
  }, [open, reducedMotion]);

  const handleFabPress = () => {
    safeHaptics('light');
    if (hasMenu) {
      setOpen((prev) => !prev);
    } else {
      onPress?.();
    }
  };

  const handleActionPress = (id: string) => {
    safeHaptics('selection');
    setOpen(false);
    onActionPress?.(id);
  };

  const iconStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${progress.value * 45}deg` }],
  }));

  if (!isFocused) {
    return null;
  }

  return (
    <>
      {open && (
        <Pressable
          onPress={() => setOpen(false)}
          accessibilityRole="button"
          accessibilityLabel="Close menu"
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: 'rgba(0,0,0,0.001)',
            zIndex: 9000,
          }}
        />
      )}

      {menuMounted && (
        <GlassContainer
          pointerEvents={open ? 'box-none' : 'none'}
          style={[StyleSheet.absoluteFill, styles.menuLayer]}
        >
          {actions?.map((action, index) => (
            <MiniAction
              key={action.id}
              action={action}
              index={index}
              progress={progress}
              right={right + MINI_INSET}
              onPress={() => handleActionPress(action.id)}
            />
          ))}
        </GlassContainer>
      )}

      <RNAnimated.View
        style={[
          {
            position: 'absolute',
            right,
            bottom: BOTTOM,
            width: SIZE,
            height: SIZE,
            borderRadius: SIZE / 2,
            backgroundColor: BRAND,
            alignItems: 'center',
            justifyContent: 'center',
            shadowColor: '#000',
            shadowOffset: { width: 0, height: 6 },
            shadowOpacity: 0.28,
            shadowRadius: 10,
            elevation: 9999,
            zIndex: 9999,
          },
          scaleStyle,
        ]}
      >
        <GradientGlassSurface shape="circle" />
        <Pressable
          onPress={handleFabPress}
          onPressIn={handlePressIn}
          onPressOut={handlePressOut}
          accessibilityRole="button"
          accessibilityLabel={hasMenu && open ? 'Close menu' : accessibilityLabel}
          accessibilityState={hasMenu ? { expanded: open } : undefined}
          style={({ pressed }) => ({
            width: '100%',
            height: '100%',
            borderRadius: SIZE / 2,
            alignItems: 'center',
            justifyContent: 'center',
            opacity: pressed ? 0.9 : 1,
          })}
        >
          <Animated.View style={iconStyle}>
            <BrandDiscMark icon={icon} mdIcon={mdIcon} />
          </Animated.View>
        </Pressable>
      </RNAnimated.View>
    </>
  );
}

function BrandDiscMark({ icon, mdIcon }: { icon: string; mdIcon: LucideIconName }) {
  if (icon !== 'plus') {
    return <SystemIcon name={icon} mdName={mdIcon} size={24} color="#FFF" />;
  }

  return (
    <View pointerEvents="none" style={styles.plusMark}>
      <View style={[styles.plusStroke, styles.plusHorizontal]} />
      <View style={[styles.plusStroke, styles.plusVertical]} />
    </View>
  );
}

type MiniActionProps = {
  action: FabAction;
  index: number;
  progress: SharedValue<number>;
  right: number;
  onPress: () => void;
};

function MiniAction({ action, index, progress, right, onPress }: MiniActionProps) {
  const { palette, isDark } = useThemePalette();
  const start = index * STAGGER;
  const span = Math.max(1 - start, 0.0001);
  const bottom = BOTTOM + SIZE + 16 + index * (MINI_SIZE + MINI_GAP);

  const containerStyle = useAnimatedStyle(() => {
    const local = Math.max(0, Math.min(1, (progress.value - start) / span));
    return {
      opacity: local,
      transform: [{ translateY: (1 - local) * 14 }, { scale: 0.9 + local * 0.1 }],
    };
  });

  const surfaceBg = isDark ? 'rgba(38, 38, 38, 0.94)' : 'rgba(255, 255, 255, 0.94)';

  return (
    <Animated.View
      pointerEvents="box-none"
      style={[
        {
          position: 'absolute',
          right,
          bottom,
          flexDirection: 'row',
          alignItems: 'center',
          zIndex: 9500,
        },
        containerStyle,
      ]}
    >
      <Pressable
        onPress={onPress}
        hitSlop={4}
        accessibilityRole="button"
        accessibilityLabel={action.label}
        style={({ pressed }) => [
          styles.miniActionButton,
          { backgroundColor: surfaceBg, opacity: pressed ? 0.82 : 1 },
        ]}
      >
        <View
          pointerEvents="none"
          style={[styles.miniActionBase, { backgroundColor: surfaceBg }]}
        />
        <Glass.Interactive
          pointerEvents="none"
          tint={isDark ? 'dark' : 'light'}
          intensity={72}
          style={[
            styles.miniActionGlass,
            { backgroundColor: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.42)' },
          ]}
        >
          <View pointerEvents="none" style={styles.miniActionContent}>
            <Text numberOfLines={1} className="text-[13px] font-semibold text-label">
              {action.label}
            </Text>
            <View style={styles.miniIconSlot}>
              <SystemIcon
                name={action.icon}
                mdName={action.mdIcon}
                size={MINI_ICON_SIZE}
                color="brand"
              />
            </View>
          </View>
        </Glass.Interactive>
        <View
          pointerEvents="none"
          style={[styles.miniActionHighlight, { borderColor: palette.borderDefault }]}
        />
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  menuLayer: {
    zIndex: 9500,
  },
  miniActionButton: {
    position: 'relative',
    height: MINI_SIZE,
    borderRadius: MINI_SIZE / 2,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.18,
    shadowRadius: 12,
    elevation: 7,
  },
  miniActionBase: {
    ...StyleSheet.absoluteFill,
    borderRadius: MINI_SIZE / 2,
  },
  miniActionGlass: {
    height: MINI_SIZE,
    borderRadius: MINI_SIZE / 2,
    overflow: 'hidden',
  },
  miniActionHighlight: {
    ...StyleSheet.absoluteFill,
    borderRadius: MINI_SIZE / 2,
    borderWidth: StyleSheet.hairlineWidth,
  },
  miniActionContent: {
    height: MINI_SIZE,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingLeft: 14,
  },
  miniIconSlot: {
    width: MINI_SIZE,
    height: MINI_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  plusMark: {
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  plusStroke: {
    position: 'absolute',
    borderRadius: 2,
    backgroundColor: '#FFF',
  },
  plusHorizontal: {
    width: 22,
    height: 2.5,
  },
  plusVertical: {
    width: 2.5,
    height: 22,
  },
});
