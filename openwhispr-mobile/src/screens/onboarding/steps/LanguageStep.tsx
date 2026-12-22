import { useCallback, useMemo, useState, type ReactElement } from 'react';
import { FlatList, Pressable, TextInput, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { iosColor } from '@/config/colors';
import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { detectPreferredLanguages } from '@/lib/deviceLanguages';
import { AppFont } from '@/lib/fonts';
import { saveOnboardingConfig } from '@/lib/onboardingMode';
import { safeHaptics } from '@/lib/utils';
import { useConfigStore } from '@/store/useConfigStore';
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
  af: 'ZA',
  ar: 'SA',
  hy: 'AM',
  az: 'AZ',
  eu: 'ES',
  be: 'BY',
  bs: 'BA',
  bg: 'BG',
  ca: 'ES',
  hr: 'HR',
  cs: 'CZ',
  da: 'DK',
  nl: 'NL',
  en: 'US',
  et: 'EE',
  fi: 'FI',
  fr: 'FR',
  gl: 'ES',
  de: 'DE',
  el: 'GR',
  he: 'IL',
  hi: 'IN',
  hu: 'HU',
  is: 'IS',
  id: 'ID',
  it: 'IT',
  ja: 'JP',
  kn: 'IN',
  kk: 'KZ',
  ko: 'KR',
  lv: 'LV',
  lt: 'LT',
  mk: 'MK',
  ms: 'MY',
  mr: 'IN',
  mi: 'NZ',
  ne: 'NP',
  no: 'NO',
  fa: 'IR',
  pl: 'PL',
  pt: 'PT',
  ro: 'RO',
  ru: 'RU',
  sr: 'RS',
  sk: 'SK',
  sl: 'SI',
  es: 'ES',
  sw: 'KE',
  sv: 'SE',
  tl: 'PH',
  ta: 'IN',
  th: 'TH',
  tr: 'TR',
  uk: 'UA',
  ur: 'PK',
  vi: 'VN',
  cy: 'GB',
  zh: 'CN',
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
  return (
    WHISPER_LANGUAGES.find((entry) => entry.code.toLowerCase().startsWith(prefix))?.code ?? null
  );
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

export function LanguageStep(): ReactElement {
  const { goNext, goBack, progress } = useOnboardingStep('language');
  const savedLanguages = useConfigStore((s) => s.config?.languages);
  const detectedCodes = useMemo(detectPreferredLanguages, []);

  const [selected, setSelected] = useState<string[]>(() =>
    normalizeLanguageCodes(
      savedLanguages && savedLanguages.length > 0 ? savedLanguages : detectedCodes,
    ),
  );
  // Snapshot initial selection on mount so toggling rows doesn't teleport them mid-tap.
  const [pinnedSet] = useState<Set<string>>(() => new Set(selected));
  const [query, setQuery] = useState('');

  const selectedSet = useMemo(() => new Set(selected), [selected]);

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

  const toggleLanguage = useCallback((code: string) => {
    setSelected((prev) => {
      if (prev.includes(code)) {
        if (prev.length <= 1) return prev;
        safeHaptics('selection');
        return prev.filter((c) => c !== code);
      }
      safeHaptics('selection');
      return [...prev, code];
    });
  }, []);

  const handleContinue = useCallback(async (): Promise<void> => {
    await saveOnboardingConfig({ languages: selected });
    await goNext();
  }, [goNext, selected]);

  const ctaLabel =
    selected.length === 1
      ? `Continue in ${LANGUAGE_BY_CODE.get(selected[0])?.label ?? 'English'}`
      : `Continue with ${selected.length} languages`;

  return (
    <OnboardingShell
      progress={progress}
      onBack={goBack}
      title="Choose your languages"
      titleAccent="languages"
      subtitle="We pre-selected your device language. Add others anytime or change them later in Settings."
      ctaLabel={ctaLabel}
      onCta={handleContinue}
    >
      <View className="flex-1 pb-2">
        <View className="mb-3 h-11 flex-row items-center gap-2 rounded-xl border border-separator bg-secondarySystemGroupedBackground px-3.5">
          <SystemIcon name="magnifyingglass" mdName="Search" size={15} color="tertiaryLabel" />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={`Search ${WHISPER_LANGUAGES.length} languages`}
            placeholderTextColor={iosColor('tertiaryLabel')}
            autoCorrect={false}
            autoCapitalize="none"
            className="flex-1 text-[15px] text-label"
            style={{ fontFamily: AppFont.regular }}
          />
          {query.length > 0 ? (
            <Pressable onPress={() => setQuery('')} hitSlop={8} accessibilityLabel="Clear search">
              <SystemIcon
                name="xmark.circle.fill"
                mdName="XCircle"
                size={16}
                color="tertiaryLabel"
              />
            </Pressable>
          ) : null}
        </View>

        <View className="flex-1 overflow-hidden rounded-2xl border border-separator bg-secondarySystemGroupedBackground">
          <FlatList
            data={filtered}
            keyExtractor={(item) => item.code}
            automaticallyAdjustKeyboardInsets
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
            showsVerticalScrollIndicator={false}
            ItemSeparatorComponent={ListSeparator}
            ListEmptyComponent={
              <Text className="px-6 py-10 text-center text-[15px] text-tertiaryLabel">
                No languages match “{query}”.
              </Text>
            }
            renderItem={({ item }) => {
              const isSelected = selectedSet.has(item.code);
              const isSoleSelection = isSelected && selected.length <= 1;
              return (
                <Pressable
                  onPress={() => toggleLanguage(item.code)}
                  disabled={isSoleSelection}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: isSelected, disabled: isSoleSelection }}
                  accessibilityLabel={item.label}
                  className={`flex-row items-center px-4 py-3 ${
                    isSelected
                      ? 'bg-primary/10 active:bg-primary/15'
                      : 'active:bg-tertiarySystemFill'
                  }`}
                >
                  <Text className="text-[22px]">{item.flag}</Text>
                  <Text
                    className="ml-3 flex-1 text-[16px] font-medium text-label"
                    numberOfLines={1}
                  >
                    {item.label}
                    {item.native !== item.label ? (
                      <Text className="text-secondaryLabel"> ({item.native})</Text>
                    ) : null}
                  </Text>
                  <SystemIcon
                    name={isSelected ? 'checkmark.circle.fill' : 'circle'}
                    mdName={isSelected ? 'CheckCircle2' : 'Circle'}
                    size={21}
                    color={isSelected ? 'brand' : 'tertiaryLabel'}
                  />
                </Pressable>
              );
            }}
          />
        </View>
      </View>
    </OnboardingShell>
  );
}

function ListSeparator() {
  return <View className="ml-14 h-px bg-separator" />;
}
