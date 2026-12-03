import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Image, StyleSheet, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { Text } from '@/components/ui/Text';
import { AppFont } from '@/android/shared/lib/fonts';
import {
  AndroidDictation,
  dictationEvents,
  type BubbleStatus,
} from '../../../modules/android-dictation/src';
import {
  AccentText,
  BubbleIcon,
  GlassButton,
  LinkButton,
  PillButton,
  Halo,
  Screen,
  keepLastWordsTogether,
  onboardingColorsFor,
  useOnboardingColors,
  useOnboardingStyles,
} from './kit';
import { useOnboardingT, type OnboardingKey } from './strings';
import type { LucideIconName } from '@/components/ui/SystemIcon';
import { BottomSheet, Group, ListRow, PillAction, TextAction } from '../settings/kit';
import { CloseButton } from '../style/kit';
import { appIcon } from './AppsScreen';
import { makeStyles } from '../ThemeProvider';
import { requestMicrophone } from './microphoneAccess';

const EMPTY: BubbleStatus = {
  overlay: false,
  accessibility: false,
  enabled: false,
  batteryExempt: false,
  microphone: false,
};

export function readStatus(): BubbleStatus {
  try {
    return AndroidDictation?.getStatus() ?? EMPTY;
  } catch {
    return EMPTY;
  }
}

// Status refreshes when the user comes back from Settings or the service reports a change.
export function useDictationStatus(onReturn?: (status: BubbleStatus) => void): BubbleStatus {
  const [status, setStatus] = useState(readStatus);
  const callback = useRef(onReturn);
  callback.current = onReturn;
  useEffect(() => {
    const refresh = () => {
      const next = readStatus();
      setStatus(next);
      return next;
    };
    const app = AppState.addEventListener('change', (state) => {
      if (state === 'active') callback.current?.(refresh());
    });
    const service = dictationEvents?.addListener('onStatusChange', refresh);
    return () => {
      app.remove();
      service?.remove();
    };
  }, []);
  return status;
}

function Toggle({ on }: { on: boolean }) {
  const p = useStyles();
  return (
    <View style={[p.toggle, on ? p.toggleOn : p.toggleOff]}>
      <View style={[p.knob, on ? { alignSelf: 'flex-end' } : null]} />
    </View>
  );
}

function SettingCard({ header, label, on }: { header?: string; label: string; on: boolean }) {
  const p = useStyles();
  const colors = useOnboardingColors();
  return (
    <View style={p.settingCard}>
      {header ? (
        <View style={p.settingHeader}>
          <Text style={{ fontSize: 16, color: colors.ink, fontFamily: AppFont.medium }}>
            {header}
          </Text>
        </View>
      ) : null}
      <View style={p.settingRow}>
        <Text style={{ flex: 1, fontSize: 16, color: colors.ink }}>{label}</Text>
        <Toggle on={on} />
      </View>
    </View>
  );
}

// Returning phones skip the practices, where the microphone is normally first asked for (Figma
// 5648:7667). Allow opens Android's own dialog; once Android stops asking, Settings is the way.
// A request Android answers without showing its dialog comes back at once.
const NO_DIALOG_MS = 500;

export function MicrophoneScreen({ onBack, onNext }: { onBack: () => void; onNext: () => void }) {
  const t = useOnboardingT();
  const s = useOnboardingStyles();
  const p = useStyles();
  const colors = useOnboardingColors();
  const [access, setAccess] = useState<'ask' | 'denied' | 'blocked'>('ask');
  const asking = useRef(false);
  // Granting fires twice (the app returning to the front, then the request
  // resolving); a second onNext would skip the step after this one.
  const advanced = useRef(false);
  const advance = useCallback(() => {
    if (advanced.current) return;
    advanced.current = true;
    onNext();
  }, [onNext]);
  const status = useDictationStatus((next) => {
    if (next.microphone) advance();
  });
  const allow = useCallback(async () => {
    if (status.microphone) return advance();
    if (asking.current) return;
    asking.current = true;
    try {
      // Android reports a dismissed dialog, and a return from Settings with
      // "Ask every time", the same as a permanent refusal, so ask again even
      // when blocked. Only a refusal that comes straight back means Android
      // showed nothing and Settings is the way.
      const started = Date.now();
      const result = await requestMicrophone();
      if (result === 'granted') return advance();
      if (access === 'blocked' && result === 'blocked' && Date.now() - started < NO_DIALOG_MS) {
        return AndroidDictation?.openSettings('app');
      }
      setAccess(result);
    } finally {
      asking.current = false;
    }
  }, [access, advance, status.microphone]);
  const steps = [
    [t('microphoneBlockedStep1'), t('microphoneBlockedStep1Row'), t('microphoneBlockedStep1Value')],
    [t('microphoneBlockedStep2'), t('microphoneBlockedStep2Row'), t('microphoneBlockedStep2Value')],
  ];
  return (
    <Screen
      onBack={onBack}
      right={<PillButton label={t('skip')} onPress={advance} />}
      footer={
        <GlassButton
          label={t(access === 'blocked' ? 'openSettings' : 'allowMicrophone')}
          onPress={() => void allow()}
        />
      }
    >
      <AccentText center text={t('microphoneTitle')} />
      <Text textBreakStrategy="balanced" style={[s.body, { textAlign: 'center' }]}>
        {keepLastWordsTogether(
          t(access === 'blocked' ? 'microphoneBlockedBody' : 'microphoneBody'),
        )}
      </Text>
      {access === 'blocked' ? (
        <View style={{ gap: 14 }}>
          {steps.map(([title, row, value], index) => (
            <View key={title} style={{ gap: 10 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <View style={p.number}>
                  <Text
                    style={{ color: colors.accent, fontSize: 13, fontFamily: AppFont.semibold }}
                  >
                    {index + 1}
                  </Text>
                </View>
                <Text
                  style={{ flex: 1, fontSize: 17, color: colors.ink, fontFamily: AppFont.medium }}
                >
                  {title}
                </Text>
              </View>
              <View
                style={{ paddingHorizontal: 16 }}
                importantForAccessibility="no-hide-descendants"
              >
                <View style={p.settingCard}>
                  <View style={p.settingRow}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={{ fontSize: 16, color: colors.ink }}>{row}</Text>
                      <Text style={{ fontSize: 13, color: colors.tertiary }}>{value}</Text>
                    </View>
                    <Text style={{ fontSize: 18, color: colors.tertiary }}>›</Text>
                  </View>
                </View>
              </View>
            </View>
          ))}
        </View>
      ) : (
        <>
          <View
            style={[s.center, { height: 118, marginTop: 8 }]}
            importantForAccessibility="no-hide-descendants"
          >
            <Halo size={117.6} color="rgba(51,102,227,0.08)" />
            <Halo size={89.6} color="rgba(51,102,227,0.16)" />
            <BubbleIcon size={56} />
          </View>
          {access === 'denied' ? (
            <View style={p.warning}>
              <Text style={{ color: colors.amberInk, fontSize: 15, lineHeight: 21 }}>
                {t('microphoneDenied')}
              </Text>
            </View>
          ) : null}
        </>
      )}
    </Screen>
  );
}

export function OverlayScreen({ onBack, onNext }: { onBack: () => void; onNext: () => void }) {
  const t = useOnboardingT();
  const s = useOnboardingStyles();
  const status = useDictationStatus((next) => {
    if (next.overlay) onNext();
  });
  return (
    <Screen
      onBack={onBack}
      right={<PillButton label={t('skip')} onPress={onNext} />}
      footer={
        <GlassButton
          label={t(status.overlay ? 'continue' : 'openSettings')}
          onPress={() => (status.overlay ? onNext() : AndroidDictation?.openSettings('overlay'))}
        />
      }
    >
      <AccentText center text={t('overlayTitle')} />
      <Text textBreakStrategy="balanced" style={[s.body, { textAlign: 'center' }]}>
        {t('overlayBody')}
      </Text>
      <OverlayArt />
    </Screen>
  );
}

// v4-07 (Figma 5278:8334), drawn on its own 352 x 274 dp board and scaled to the screen's width,
// so the arrow always lands on top of the switch.
const ART = { width: 352, height: 274 };

function OverlayArt() {
  const t = useOnboardingT();
  const s = useOnboardingStyles();
  const p = useStyles();
  const colors = useOnboardingColors();
  const [width, setWidth] = useState(0);
  const scale = width / ART.width;
  return (
    <View
      style={{ width: '100%', aspectRatio: ART.width / ART.height, marginTop: 8 }}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      importantForAccessibility="no-hide-descendants"
    >
      {width > 0 ? (
        <View
          style={{
            width: ART.width,
            height: ART.height,
            transform: [{ scale }],
            transformOrigin: 'top left',
          }}
        >
          <View style={[p.overlayBubble, s.center]}>
            <Halo size={117.6} color="rgba(51,102,227,0.08)" />
            <Halo size={89.6} color="rgba(51,102,227,0.16)" />
            <BubbleIcon size={56} />
          </View>
          <View style={p.overlayCard}>
            <SettingCard header="OpenWhispr" label={t('overlaySetting')} on />
          </View>
          <Svg
            width={ART.width}
            height={ART.height}
            style={StyleSheet.absoluteFill}
            pointerEvents="none"
          >
            <Path
              d="M 220 59 C 290 59 285.26 119 279.26 228"
              stroke={colors.accent}
              strokeWidth={2}
              fill="none"
              strokeLinecap="round"
            />
            <Path
              d="M 271.26 220 L 279.26 230 L 287.26 220"
              stroke={colors.accent}
              strokeWidth={2}
              fill="none"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </Svg>
        </View>
      ) : null}
    </View>
  );
}

type DisclosureRow = [LucideIconName, OnboardingKey, OnboardingKey];
const DISCLOSURE_READS: DisclosureRow[] = [
  ['Keyboard', 'disclosureFieldTitle', 'disclosureFieldBody'],
  ['Sparkles', 'disclosureSelectionTitle', 'disclosureSelectionBody'],
  ['BookText', 'disclosureFixesTitle', 'disclosureFixesBody'],
  ['Smartphone', 'disclosureAppTitle', 'disclosureAppBody'],
];
const DISCLOSURE_NEVER: DisclosureRow[] = [
  ['Lock', 'disclosurePasswordsTitle', 'disclosurePasswordsBody'],
  ['CloudOff', 'disclosureCloudTitle', 'disclosureCloudBody'],
];

export function AccessibilityScreen({
  onBack,
  onNext,
}: {
  onBack: () => void;
  onNext: () => void;
}) {
  const t = useOnboardingT();
  const s = useOnboardingStyles();
  const p = useStyles();
  const colors = useOnboardingColors();
  const [notice, setNotice] = useState(false);
  const [opened, setOpened] = useState(false);
  const status = useDictationStatus((next) => {
    if (next.accessibility) onNext();
  });
  const steps = [
    {
      title: t('accessibilityStep1'),
      art: (
        <View style={p.settingCard}>
          <View style={p.settingRow}>
            <Text style={{ flex: 1, fontSize: 16, color: colors.ink }}>
              {t('accessibilityStep1Row')}
            </Text>
            <Text style={{ fontSize: 18, color: colors.tertiary }}>›</Text>
          </View>
        </View>
      ),
    },
    {
      title: t('accessibilityStep2', { service: t('accessibilityService') }),
      art: (
        <SettingCard
          header={`‹  ${t('accessibilityService')}`}
          label={t('accessibilityStep2On')}
          on
        />
      ),
    },
    {
      title: t('accessibilityStep3'),
      art: (
        <SettingCard
          label={t('accessibilityShortcut', { service: t('accessibilityService') })}
          on={false}
        />
      ),
    },
  ];
  return (
    <Screen
      onBack={onBack}
      right={<PillButton label={t('skip')} onPress={onNext} />}
      footer={
        <>
          {opened && !status.accessibility ? (
            <Text
              textBreakStrategy="balanced"
              style={[s.caption, { textAlign: 'center', marginBottom: 8 }]}
            >
              {t('waitingForSetting')}
            </Text>
          ) : null}
          <GlassButton
            label={t('continue')}
            onPress={() => (status.accessibility ? onNext() : setNotice(true))}
          />
        </>
      }
    >
      <AccentText center text={t('accessibilityTitle')} />
      <Text textBreakStrategy="balanced" style={[s.body, { textAlign: 'center' }]}>
        {t('accessibilityBody')}
      </Text>
      <View style={{ gap: 14 }}>
        {steps.map((step, index) => (
          <View key={step.title} style={{ gap: 10 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <View style={p.number}>
                <Text style={{ color: colors.accent, fontSize: 13, fontFamily: AppFont.semibold }}>
                  {index + 1}
                </Text>
              </View>
              <Text style={{ fontSize: 17, color: colors.ink, fontFamily: AppFont.medium }}>
                {step.title}
              </Text>
            </View>
            <View style={{ paddingHorizontal: 16 }} importantForAccessibility="no-hide-descendants">
              {step.art}
            </View>
          </View>
        ))}
      </View>
      {/* Google Play's Accessibility disclosure: what the service reads, where it goes, what it
          never does. Only Agree opens Android's settings. */}
      <BottomSheet
        visible={notice}
        onClose={() => setNotice(false)}
        title={t('disclosureTitle')}
        trailing={<CloseButton onPress={() => setNotice(false)} />}
      >
        <Group title={t('disclosureReads')}>
          {DISCLOSURE_READS.map(([icon, title, subtitle]) => (
            <ListRow
              key={title}
              icon={icon}
              title={t(title)}
              subtitle={t(subtitle)}
              trailing={null}
            />
          ))}
        </Group>
        <Group>
          {DISCLOSURE_NEVER.map(([icon, title, subtitle]) => (
            <ListRow
              key={title}
              icon={icon}
              title={t(title)}
              subtitle={t(subtitle)}
              trailing={null}
            />
          ))}
        </Group>
        <View style={{ gap: 4 }}>
          <PillAction
            primary
            label={t('agreeAndOpen')}
            onPress={() => {
              setNotice(false);
              setOpened(true);
              AndroidDictation?.openSettings('accessibility');
            }}
          />
          <TextAction label={t('notNow')} onPress={() => setNotice(false)} />
        </View>
      </BottomSheet>
    </Screen>
  );
}

export function BatteryScreen({ onBack, onNext }: { onBack: () => void; onNext: () => void }) {
  const t = useOnboardingT();
  const s = useOnboardingStyles();
  const p = useStyles();
  const colors = useOnboardingColors();
  const [opened, setOpened] = useState(false);
  const status = useDictationStatus(() => {
    if (opened) onNext();
  });
  const go = useCallback(() => {
    if (status.batteryExempt) return onNext();
    setOpened(true);
    AndroidDictation?.openSettings('battery');
  }, [onNext, status.batteryExempt]);
  return (
    <Screen
      onBack={onBack}
      footer={
        <>
          <GlassButton label={t('continue')} onPress={go} />
          <LinkButton label={t('skip')} onPress={onNext} />
        </>
      }
    >
      <AccentText center text={t('batteryTitle')} />
      <Text textBreakStrategy="balanced" style={[s.body, { textAlign: 'center' }]}>
        {t('batteryBody')}
      </Text>
      <View style={p.keyboardArt} importantForAccessibility="no-hide-descendants">
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <View style={p.fakeField}>
            <Text style={{ color: colors.tertiary, fontSize: 15 }}>{t('messagePlaceholder')}</Text>
          </View>
          <View>
            <BubbleIcon size={44} />
            <View style={p.dot} />
          </View>
        </View>
        <View style={p.keys}>
          {[10, 9, 7].map((count, row) => (
            <View key={row} style={{ flexDirection: 'row', gap: 5, justifyContent: 'center' }}>
              {Array.from({ length: count }, (_, index) => (
                <View key={index} style={[p.key, row === 2 && index % 6 === 0 && { width: 36 }]} />
              ))}
            </View>
          ))}
        </View>
      </View>
      <View style={p.warning}>
        <Text style={{ color: colors.amberInk, fontSize: 15, lineHeight: 21 }}>
          {t('batteryWarning')}
        </Text>
      </View>
    </Screen>
  );
}

export function NotificationsScreen({
  onBack,
  onAllow,
  onSkip,
}: {
  onBack: () => void;
  onAllow: () => void;
  onSkip: () => void;
}) {
  const t = useOnboardingT();
  const s = useOnboardingStyles();
  const p = useStyles();
  return (
    <Screen
      onBack={onBack}
      footer={
        <>
          <GlassButton label={t('allowNotifications')} onPress={onAllow} />
          <LinkButton label={t('skip')} onPress={onSkip} />
        </>
      }
    >
      <AccentText center text={t('notificationsTitle')} />
      <Text textBreakStrategy="balanced" style={[s.body, { textAlign: 'center' }]}>
        {t('notificationsBody')}
      </Text>
      <View style={{ height: 170, marginTop: 8 }} importantForAccessibility="no-hide-descendants">
        <View style={[p.notification, p.notificationBack]}>
          <Image source={appIcon('whatsapp')} style={p.notificationIcon} />
          <View style={{ flex: 1 }}>
            <Text style={p.notificationMeta}>WhatsApp · {t('notificationAgo')}</Text>
            <Text style={p.notificationTitle}>{t('notificationFriend')}</Text>
            <Text style={p.notificationBody}>{t('notificationFriendMessage')}</Text>
          </View>
        </View>
        <View style={[p.notification, p.notificationFront]}>
          <BubbleIcon size={40} />
          <View style={{ flex: 1 }}>
            <Text style={p.notificationMeta}>
              {t('notificationApp')} · {t('notificationNow')}
            </Text>
            <Text style={p.notificationTitle}>{t('notificationTitle')}</Text>
            <Text style={p.notificationBody}>{t('notificationBody')}</Text>
          </View>
        </View>
      </View>
    </Screen>
  );
}

const useStyles = makeStyles((t) => {
  const colors = onboardingColorsFor(t);
  const k = t.tokens;
  const glassEdge = t.flat;
  return {
    // Toggle/Switch from the design system (4173:8).
    toggle: { width: 52.5, height: 23, borderRadius: 12, padding: 1.6, justifyContent: 'center' },
    toggleOn: t.glass,
    toggleOff: t.inset,
    knob: { ...t.knob, width: 32, height: 19.7, borderRadius: 10 },
    settingCard: { ...glassEdge, borderRadius: 20, overflow: 'hidden' },
    settingHeader: { backgroundColor: k.surface2, paddingHorizontal: 18, paddingVertical: 14 },
    settingRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 18,
      paddingVertical: 16,
      gap: 12,
    },
    overlayBubble: {
      position: 'absolute',
      left: 176 - 58.8,
      top: 0,
      width: 117.6,
      height: 117.6,
    },
    overlayCard: { position: 'absolute', left: 27.5, width: 297, top: 169 },
    number: {
      width: 24,
      height: 24,
      borderRadius: 12,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    keyboardArt: {
      ...glassEdge,
      borderRadius: 24,
      padding: 14,
      gap: 12,
      marginTop: 8,
    },
    fakeField: {
      flex: 1,
      backgroundColor: colors.fill,
      borderRadius: 20,
      minHeight: 40,
      justifyContent: 'center',
      paddingHorizontal: 14,
    },
    dot: {
      position: 'absolute',
      top: -2,
      right: -2,
      width: 12,
      height: 12,
      borderRadius: 6,
      backgroundColor: k.warning,
      borderWidth: 2,
      borderColor: k.surface,
    },
    keys: { backgroundColor: colors.fill, borderRadius: 14, padding: 8, gap: 6 },
    key: { width: 24, height: 30, borderRadius: 5, backgroundColor: k.surface },
    warning: {
      backgroundColor: colors.amberBg,
      borderColor: colors.amberLine,
      borderWidth: 1,
      borderRadius: 16,
      padding: 14,
    },
    notification: {
      position: 'absolute',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      backgroundColor: colors.surface,
      borderRadius: 22,
      padding: 14,
    },
    notificationBack: {
      left: 24,
      right: 24,
      top: 0,
      opacity: 0.5,
      backgroundColor: colors.surface2,
    },
    notificationFront: {
      left: 0,
      right: 0,
      top: 46,
      shadowColor: '#000000',
      shadowOpacity: t.scheme === 'dark' ? 0.4 : 0.12,
      shadowRadius: 18,
      shadowOffset: { width: 0, height: 8 },
      elevation: 6,
    },
    notificationIcon: { width: 40, height: 40, borderRadius: 10 },
    notificationMeta: { fontSize: 13, color: colors.tertiary },
    notificationTitle: { fontSize: 17, color: colors.ink, fontFamily: AppFont.semibold },
    notificationBody: { fontSize: 14, color: colors.secondary },
  };
});
