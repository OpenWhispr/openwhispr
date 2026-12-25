import { useTranslation } from "react-i18next";
import { Check, ChevronDown, Globe } from "../icons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { cn } from "../lib/utils";
import {
  getUiLanguageOption,
  normalizeUiLanguage,
  UI_LANGUAGE_OPTIONS,
  type UiLanguage,
} from "../../locales/uiLanguages";

interface OnboardingLanguageSwitcherProps {
  compact?: boolean;
}

export function OnboardingLanguageSwitcher({ compact = false }: OnboardingLanguageSwitcherProps) {
  const { t, i18n } = useTranslation();
  const activeLocale = normalizeUiLanguage(i18n?.resolvedLanguage ?? i18n?.language);
  const activeOption = getUiLanguageOption(activeLocale);
  const direction = i18n?.dir?.(activeLocale) ?? (activeLocale === "ar" ? "rtl" : "ltr");
  const label = t("settings.language.uiLabel");

  const handleSelect = (language: UiLanguage) => {
    if (language === activeLocale) return;
    void import("../../locales/uiLanguageRuntime").then(({ selectUiLanguage }) =>
      selectUiLanguage(language)
    );
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          dir={direction}
          title={label}
          aria-label={`${label}, ${activeOption.label}`}
          data-no-window-drag=""
          className={cn(
            "group inline-flex h-8 max-w-36 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2",
            compact
              ? "bg-black/15 text-white/90 backdrop-blur-sm hover:bg-black/25 hover:text-white data-[state=open]:bg-black/25 data-[state=open]:text-white focus-visible:ring-white/40"
              : "border border-[var(--onboarding-control-border)] bg-[var(--onboarding-surface)]/85 text-[var(--onboarding-text-secondary)] backdrop-blur-sm hover:bg-[var(--onboarding-surface-hover)] hover:text-[var(--onboarding-text-primary)] data-[state=open]:bg-[var(--onboarding-surface-hover)] data-[state=open]:text-[var(--onboarding-text-primary)] focus-visible:ring-[color-mix(in_srgb,var(--onboarding-accent)_30%,transparent)]"
          )}
        >
          <Globe className="size-3.5 shrink-0 opacity-85" aria-hidden="true" />
          <span className="truncate">{activeOption.label}</span>
          <ChevronDown
            className="size-3 shrink-0 opacity-70 transition-transform duration-150 group-data-[state=open]:rotate-180"
            aria-hidden="true"
          />
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align={direction === "rtl" ? "start" : "end"}
        sideOffset={6}
        collisionPadding={12}
        data-no-window-drag=""
        className="z-[70] min-w-[10.5rem] max-h-[min(24rem,calc(100vh-5rem))] overflow-y-auto p-1"
      >
        {UI_LANGUAGE_OPTIONS.map((option) => {
          const isSelected = option.value === activeLocale;
          return (
            <DropdownMenuItem
              key={option.value}
              textValue={option.label}
              aria-current={isSelected ? "true" : undefined}
              onSelect={() => handleSelect(option.value)}
              className={cn(
                "justify-between gap-3 rounded-lg px-2.5 py-1.5 text-xs font-medium",
                isSelected
                  ? "text-[var(--onboarding-text-primary)]"
                  : "text-[var(--onboarding-text-secondary)] focus:text-[var(--onboarding-text-primary)]"
              )}
            >
              <span lang={option.value} className="truncate">
                {option.label}
              </span>
              {isSelected && (
                <Check
                  className="size-3.5 shrink-0 text-[var(--onboarding-accent)]"
                  aria-hidden="true"
                />
              )}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
