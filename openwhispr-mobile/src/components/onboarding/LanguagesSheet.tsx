import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { FlatList, Modal, Platform, Pressable, TextInput, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { iosColor } from '@/config/colors';
import { AppFont } from '@/lib/fonts';
import registry from '@/config/languageRegistry.json';

interface RegistryEntry {
  code: string;
  label: string;
  whisper?: boolean;
}

export interface SupportedLanguage {
  code: string;
  label: string;
  native: string;
  flag: string;
}

const LANGUAGE_TO_COUNTRY: Record<string, string> = {
  af: 'ZA', ar: 'SA', hy: 'AM', az: 'AZ', eu: 'ES', be: 'BY', bs: 'BA', bg: 'BG',
  ca: 'ES', hr: 'HR', cs: 'CZ', da: 'DK', nl: 'NL', en: 'US', et: 'EE', fi: 'FI',
  fr: 'FR', gl: 'ES', de: 'DE', el: 'GR', he: 'IL', hi: 'IN', hu: 'HU', is: 'IS',
  id: 'ID', it: 'IT', ja: 'JP', kn: 'IN', kk: 'KZ', ko: 'KR', lv: 'LV', lt: 'LT',
  mk: 'MK', ms: 'MY', mr: 'IN', mi: 'NZ', ne: 'NP', no: 'NO', fa: 'IR', pl: 'PL',
  pt: 'PT', ro: 'RO', ru: 'RU', sr: 'RS', sk: 'SK', sl: 'SI', es: 'ES', sw: 'KE',
  sv: 'SE', tl: 'PH', ta: 'IN', th: 'TH', tr: 'TR', uk: 'UA', ur: 'PK', vi: 'VN',
  cy: 'GB', zh: 'CN',
};

function countryToFlag(country: string): string {
  return country
    .toUpperCase()
    .replace(/./g, (c) => String.fromCodePoint(0x1f1e6 + c.charCodeAt(0) - 65));
}

function flagFor(code: string): string {
  if (code.includes('-')) {
    const region = code.split('-')[1];
    if (region && region.length === 2) return countryToFlag(region);
  }
  const country = LANGUAGE_TO_COUNTRY[code.toLowerCase()];
  return country ? countryToFlag(country) : '🌐';
}

function resolveNativeName(code: string, fallback: string): string {
  try {
    const base = code.split('-')[0];
    const native = new Intl.DisplayNames([code], { type: 'language' }).of(base);
    return native || fallback;
  } catch {
    return fallback;
  }
}

export const WHISPER_LANGUAGES: SupportedLanguage[] = (registry.languages as RegistryEntry[])
  .filter((entry) => entry.whisper)
  .map((entry) => ({
    code: entry.code,
    label: entry.label,
    native: resolveNativeName(entry.code, entry.label),
    flag: flagFor(entry.code),
  }))
  .sort((a, b) => a.label.localeCompare(b.label));

const LANGUAGE_BY_CODE = new Map(WHISPER_LANGUAGES.map((l) => [l.code, l]));

function resolveSupportedCode(code: string): string | null {
  if (LANGUAGE_BY_CODE.has(code)) return code;
  const base = code.split('-')[0].toLowerCase();
  if (LANGUAGE_BY_CODE.has(base)) return base;
  const defaultCountry = LANGUAGE_TO_COUNTRY[base];
  if (defaultCountry) {
    const regional = `${base}-${defaultCountry}`;
    if (LANGUAGE_BY_CODE.has(regional)) return regional;
  }
  const prefix = `${base}-`;
  return WHISPER_LANGUAGES.find((entry) => entry.code.toLowerCase().startsWith(prefix))?.code ?? null;
}

/**
 * Normalizes legacy/fallback codes (e.g. `'en'` → `'en-US'`), deduplicates, and guarantees at
 * least one supported code so checkmarks and removal always match registry entries.
 */
export function normalizeLanguageCodes(codes: string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const code of codes) {
    const resolved = resolveSupportedCode(code);
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      normalized.push(resolved);
    }
  }
  return normalized.length > 0 ? normalized : ['en-US'];
}

export function formatLanguageSummary(codes: string[]): string {
  const labels = normalizeLanguageCodes(codes)
    .map((code) => LANGUAGE_BY_CODE.get(code)?.label)
    .filter((label): label is string => Boolean(label));
  return labels.length > 0 ? labels.join(', ') : 'English (US)';
}

interface LanguagesSheetProps {
  visible: boolean;
  selectedCodes: string[];
  onToggle: (code: string) => void;
  onClose: () => void;
}

export function LanguagesSheet({
  visible,
  selectedCodes,
  onToggle,
  onClose,
}: LanguagesSheetProps): ReactElement {
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState('');
  const selectedSet = useMemo(() => new Set(selectedCodes), [selectedCodes]);
  // Snapshot initial selection when the sheet opens so tapping rows doesn't teleport them mid-tap.
  const [pinnedSet, setPinnedSet] = useState<Set<string>>(() => new Set(selectedCodes));

  useEffect(() => {
    if (visible) {
      setPinnedSet(new Set(selectedCodes));
    } else {
      setQuery('');
    }
    // Intentionally only snapshot when visibility transitions, not on every toggle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    const list = term
      ? WHISPER_LANGUAGES.filter(
          (l) => l.label.toLowerCase().includes(term) || l.native.toLowerCase().includes(term),
        )
      : WHISPER_LANGUAGES;
    return [...list].sort((a, b) => {
      const aPinned = pinnedSet.has(a.code) ? 0 : 1;
      const bPinned = pinnedSet.has(b.code) ? 0 : 1;
      return aPinned - bPinned;
    });
  }, [pinnedSet, query]);

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <SafeAreaView
        edges={Platform.OS === 'ios' ? ['left', 'right'] : ['top', 'left', 'right']}
        className="flex-1 bg-systemBackground"
      >
        <View className="flex-row items-center justify-between px-6 pb-3 pt-8">
          <Text accessibilityRole="header" className="text-[22px] font-bold text-label">
            Spoken languages
          </Text>
          <Pressable
            onPress={onClose}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Done"
            style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}
          >
            <Text className="text-[17px] font-semibold text-primary">Done</Text>
          </Pressable>
        </View>

        <View className="px-6 pb-4">
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={`Search ${WHISPER_LANGUAGES.length} languages`}
            placeholderTextColor={iosColor('tertiaryLabel')}
            autoCorrect={false}
            autoCapitalize="none"
            className="h-11 rounded-xl border border-separator bg-secondarySystemGroupedBackground px-4 text-[15px] text-label"
            style={{ fontFamily: AppFont.regular }}
          />
        </View>

        <FlatList
          data={filtered}
          keyExtractor={(item) => item.code}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingHorizontal: 24, paddingBottom: insets.bottom + 24 }}
          ItemSeparatorComponent={ListSeparator}
          ListEmptyComponent={
            <Text className="mt-12 text-center text-[15px] text-tertiaryLabel">
              No languages match “{query}”.
            </Text>
          }
          renderItem={({ item }) => {
            const isSelected = selectedSet.has(item.code);
            const isSoleSelection = isSelected && selectedCodes.length <= 1;
            return (
              <Pressable
                onPress={() => onToggle(item.code)}
                disabled={isSoleSelection}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: isSelected, disabled: isSoleSelection }}
                accessibilityLabel={item.label}
                className={`flex-row items-center rounded-2xl border bg-secondarySystemGroupedBackground px-4 py-3 active:opacity-80 ${
                  isSelected ? 'border-primary' : 'border-separator'
                }`}
                style={isSoleSelection ? { opacity: 0.7 } : undefined}
              >
                <Text className="text-[26px]">{item.flag}</Text>
                <Text className="ml-3 flex-1 text-[16px] font-semibold text-label">
                  {item.label}
                  {item.native !== item.label ? (
                    <Text className="text-secondaryLabel"> ({item.native})</Text>
                  ) : null}
                </Text>
                <SystemIcon
                  name={isSelected ? 'checkmark.circle.fill' : 'circle'}
                  mdName={isSelected ? 'CheckCircle2' : 'Circle'}
                  size={22}
                  color={isSelected ? 'brand' : 'tertiaryLabel'}
                />
              </Pressable>
            );
          }}
        />
      </SafeAreaView>
    </Modal>
  );
}

function ListSeparator() {
  return <View className="h-2.5" />;
}
