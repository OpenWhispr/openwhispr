import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, ScrollView, useWindowDimensions } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useHome } from '../home/kit';
import {
  AndroidDictation,
  type DictationMicrophone,
  type MicrophoneCheck,
} from '../../../modules/android-dictation/src';
import { BottomSheet, Group, ListRow, PillAction, TextAction } from './kit';
import { requestRuntime } from './permissions';
import { type SettingsKey, useSettingsT } from './strings';

const names = { phone: 'phoneMic', usb: 'usbMic', default: 'defaultMic' } as const;
const levels: Record<MicrophoneCheck['signal'], SettingsKey> = {
  silent: 'micSilent',
  quiet: 'micQuiet',
  interrupted: 'micInterrupted',
  sound: 'micSound',
};

const styles = {
  shortcut: { flexDirection: 'row', gap: 8, alignItems: 'center', minHeight: 48, flexShrink: 1 },
  content: { gap: 12 },
} as const;

export function MicrophoneRow({ home = false }: { home?: boolean }) {
  const t = useSettingsT();
  const { c, type } = useHome();
  const focused = useIsFocused();
  const { height } = useWindowDimensions();
  const [choice, setChoice] = useState(
    () => AndroidDictation?.getDictationMicrophone?.() ?? 'default',
  );
  const [open, setOpen] = useState(false);
  const [usb, setUsb] = useState<string | null>(null);
  const [result, setResult] = useState('');
  const [testing, setTesting] = useState(false);
  const attempt = useRef(0);

  useEffect(() => {
    if (focused) setChoice(AndroidDictation?.getDictationMicrophone?.() ?? 'default');
  }, [focused]);
  const stop = useCallback(() => {
    attempt.current++;
    AndroidDictation?.cancelMicrophoneCheck?.();
    setTesting(false);
  }, []);
  useEffect(() => {
    if (!open) return;
    const refresh = () => setUsb(AndroidDictation?.getUsbMicrophone?.() ?? null);
    refresh();
    const timer = setInterval(refresh, 1500);
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') stop();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
      stop();
    };
  }, [open, stop]);

  const close = () => {
    setOpen(false);
    setResult('');
  };
  const select = (value: DictationMicrophone) => {
    AndroidDictation?.setDictationMicrophone?.(value);
    setChoice(value);
    setResult('');
  };
  const test = async () => {
    if (!AndroidDictation?.checkMicrophone) return;
    const token = ++attempt.current;
    setResult('');
    setTesting(true);
    try {
      const granted = await requestRuntime('microphone');
      if (token !== attempt.current) return;
      if (!granted) {
        setResult(t('micOffBody'));
        return;
      }
      const { device, signal } = await AndroidDictation.checkMicrophone();
      if (token === attempt.current && signal) {
        setResult(`${device || t('micUnknown')} · ${t(levels[signal])}`);
      }
    } catch {
      if (token === attempt.current) setResult(t('micUnavailable'));
    } finally {
      if (token === attempt.current) setTesting(false);
    }
  };
  return (
    <>
      {home ? (
        <Pressable
          cssInterop={false}
          accessibilityRole="button"
          accessibilityLabel={`${t('dictationMic')}, ${t(names[choice])}`}
          style={styles.shortcut}
          onPress={() => setOpen(true)}
        >
          <SystemIcon name="mic" mdName="Mic" size={18} color={c.secondary} />
          <Text numberOfLines={1} style={[type.subhead, { color: c.secondary }]}>
            {t(names[choice])}
          </Text>
          <SystemIcon name="chevron.down" mdName="ChevronDown" size={16} color={c.secondary} />
        </Pressable>
      ) : (
        <ListRow
          icon="Mic"
          title={t('microphone')}
          subtitle={t(names[choice])}
          onPress={() => setOpen(true)}
        />
      )}
      <BottomSheet visible={open} onClose={close} title={t('dictationMic')}>
        <ScrollView style={{ maxHeight: height * 0.65 }} contentContainerStyle={styles.content}>
          <Text style={[type.subhead, { color: c.secondary }]}>{t('dictationMicBody')}</Text>
          <Group inset={14} footer={result || t('micTestHint')}>
            {(['phone', 'usb', 'default'] as const).map((value) => {
              const missing = value === 'usb' && usb === null;
              return (
                <ListRow
                  key={value}
                  title={t(names[value])}
                  subtitle={value === 'usb' ? usb || t('usbMissing') : undefined}
                  selected={value === choice}
                  trailing={value === choice ? undefined : null}
                  dimmed={missing}
                  onPress={testing || missing ? undefined : () => select(value)}
                />
              );
            })}
          </Group>
          <PillAction
            primary
            label={t(testing ? 'micTesting' : 'micTest')}
            disabled={!testing && choice === 'usb' && usb === null}
            onPress={testing ? stop : test}
          />
          <TextAction label={t('done')} onPress={close} />
        </ScrollView>
      </BottomSheet>
    </>
  );
}
