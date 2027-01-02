import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { InfoBox } from "../ui/InfoBox";
import { Textarea } from "../ui/textarea";
import { BidiInterpolatedText, BIDI_VALUE_TOKEN } from "../ui/BidiInterpolatedText";
import { escapeClearsTarget } from "../ui/escapeClears";
import LanguageSelector, { type LanguageOption } from "../ui/LanguageSelector";
import { ChevronDown, Globe, Monitor, X } from "../icons";
import { cn } from "../lib/utils";
import registry from "../../config/languageRegistry.json";
import { resolveDictationTranslationInference } from "../../helpers/dictationTranslationInference";
import { getProviderDisplayName } from "../../models/ModelRegistry";
import { getSettings, isCloudTranslationMode } from "../../stores/settingsStore";
import {
  ALL_DICTATION_TONES,
  MAX_CUSTOM_STYLE_LENGTH,
  POPULAR_RULE_WEBSITES,
  rankInstalledRuleApps,
  ruleTargetKey,
  type AppDictationRule,
  type AppRuleMatch,
  type AppRuleOverrides,
  type AppRuleStyle,
  type DictationTone,
} from "../../config/toneStyle";
import { normalizeSiteHost } from "../../utils/siteHost.js";

const MAX_DEFAULT_ITEMS_PER_SECTION = 4;

type InstalledAppEntry = { name: string; appId?: string };

interface AppRuleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rule: AppDictationRule | null;
  existingRules: readonly AppDictationRule[];
  useCleanupModel: boolean;
  localCleanup: boolean;
  onSave: (rule: AppDictationRule) => void;
  onEditExisting?: (rule: AppDictationRule) => void;
  onDelete?: (ruleId: string) => void;
}

type StyleMode = AppRuleStyle["mode"];
type PasteChoice = "default" | "autopaste" | "clipboard";

type ComboboxOption =
  | { key: string; section: "typedSite"; host: string }
  | { key: string; section: "installed"; app: InstalledAppEntry }
  | { key: string; section: "websites"; host: string }
  | { key: string; section: "manualApp"; name: string };

const STYLE_EXAMPLE_KEYS = ["technical", "bullets", "concise"] as const;

const MODE_LABEL_KEYS: Record<string, string> = {
  openwhispr: "openwhispr",
  local: "local",
  "self-hosted": "selfHosted",
  enterprise: "enterprise",
};

/** Where a rule's translation would run with today's translation settings. */
function ruleTranslationRoute(translationTargetLanguage: string) {
  return resolveDictationTranslationInference(
    { ...getSettings(), useDictationTranslation: true, translationTargetLanguage },
    { isCloudTranslation: isCloudTranslationMode() }
  );
}

interface TargetOptionProps {
  id: string;
  kind: AppRuleMatch["kind"];
  active: boolean;
  className?: string;
  onHighlight: () => void;
  onSelect: () => void;
  children: ReactNode;
}

function TargetOption({
  id,
  kind,
  active,
  className,
  onHighlight,
  onSelect,
  children,
}: TargetOptionProps) {
  const Icon = kind === "site" ? Globe : Monitor;
  return (
    <button
      id={id}
      role="option"
      tabIndex={-1}
      aria-selected={active}
      type="button"
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={onHighlight}
      onClick={onSelect}
      className={cn(
        "flex w-full items-center gap-2.5 px-3 py-1.5 text-start text-xs text-primary outline-none",
        active && "bg-state-hover",
        className
      )}
    >
      <Icon className="size-3.5 shrink-0 text-secondary" />
      <span className="truncate">{children}</span>
    </button>
  );
}

export default function AppRuleDialog({
  open,
  onOpenChange,
  rule,
  existingRules,
  useCleanupModel,
  localCleanup,
  onSave,
  onEditExisting,
  onDelete,
}: AppRuleDialogProps) {
  const { t } = useTranslation();
  const listboxId = useId();
  const targetInputId = useId();
  const customStyleId = useId();
  const saveHintId = useId();

  const [selectedTarget, setSelectedTarget] = useState<{
    name: string;
    match: AppRuleMatch;
  } | null>(null);
  const [query, setQuery] = useState("");
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [installedApps, setInstalledApps] = useState<InstalledAppEntry[]>([]);
  const [appsLoading, setAppsLoading] = useState(false);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const [dropdownPos, setDropdownPos] = useState({ top: 0, left: 0, width: 0 });

  const [styleMode, setStyleMode] = useState<StyleMode>("custom");
  const [presetTone, setPresetTone] = useState<DictationTone>("formal");
  const [customInstruction, setCustomInstruction] = useState("");

  const [overridesOpen, setOverridesOpen] = useState(false);
  const [language, setLanguage] = useState("");
  const [translationTarget, setTranslationTarget] = useState("");
  const [pasteChoice, setPasteChoice] = useState<PasteChoice>("default");
  const [keepInClipboard, setKeepInClipboard] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);

  const pickerContainerRef = useRef<HTMLDivElement>(null);
  const comboboxBoxRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogContentRef = useRef<HTMLDivElement | null>(null);
  // Radix keeps the Esc handler it first saw, so the open state is read through a ref.
  const dropdownOpenRef = useRef(dropdownOpen);
  useEffect(() => {
    dropdownOpenRef.current = dropdownOpen;
  }, [dropdownOpen]);

  const setDialogNode = useCallback((node: HTMLDivElement | null) => {
    dialogContentRef.current = node;
    setPortalTarget(node);
  }, []);

  // Sync draft fields whenever dialog opens or switches rule.
  useEffect(() => {
    if (!open) return;
    if (rule) {
      setSelectedTarget({ name: rule.name, match: rule.match });
      setQuery("");
      setDropdownOpen(false);
      setHighlightedIndex(0);
      setStyleMode(rule.style.mode);
      setPresetTone(rule.style.mode === "preset" ? rule.style.tone : "formal");
      setCustomInstruction(rule.style.mode === "custom" ? rule.style.instruction : "");
      setLanguage(rule.overrides?.language ?? "");
      setTranslationTarget(rule.overrides?.translationTarget ?? "");
      const nextPaste: PasteChoice =
        rule.overrides?.autoPaste === undefined
          ? "default"
          : rule.overrides.autoPaste
            ? "autopaste"
            : "clipboard";
      setPasteChoice(nextPaste);
      setKeepInClipboard(Boolean(rule.overrides?.keepInClipboard));
      setOverridesOpen(
        Boolean(
          rule.overrides?.language ||
          rule.overrides?.translationTarget ||
          rule.overrides?.autoPaste !== undefined ||
          rule.overrides?.keepInClipboard
        )
      );
    } else {
      setSelectedTarget(null);
      setQuery("");
      setDropdownOpen(false);
      setHighlightedIndex(0);
      setStyleMode("custom");
      setPresetTone("formal");
      setCustomInstruction("");
      setLanguage("");
      setTranslationTarget("");
      setPasteChoice("default");
      setKeepInClipboard(false);
      setOverridesOpen(false);
    }
  }, [open, rule]);

  // Load installed desktop apps when dialog opens.
  useEffect(() => {
    if (!open) return;
    const listApps = window.electronAPI?.listDictationTargetApps;
    if (!listApps) {
      setAppsLoading(false);
      return;
    }
    let active = true;
    setAppsLoading(true);
    listApps()
      .then((res) => {
        if (!active || !res) return;
        setInstalledApps(Array.isArray(res.installedApps) ? res.installedApps : []);
      })
      .catch(() => {
        if (!active) return;
        setInstalledApps([]);
      })
      .finally(() => {
        if (active) setAppsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open]);

  // Position portaled dropdown relative to dialog container so scrollable body never clips it.
  const updateDropdownPosition = useCallback(() => {
    const anchor = comboboxBoxRef.current ?? inputRef.current;
    if (!anchor || !portalTarget) return;
    const inputRect = anchor.getBoundingClientRect();
    const dialogRect = portalTarget.getBoundingClientRect();
    setDropdownPos({
      top: inputRect.bottom - dialogRect.top + 4,
      left: inputRect.left - dialogRect.left,
      width: inputRect.width,
    });
  }, [portalTarget]);

  useLayoutEffect(() => {
    if (!dropdownOpen) return;
    updateDropdownPosition();
  }, [dropdownOpen, updateDropdownPosition]);

  useEffect(() => {
    if (!dropdownOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        pickerContainerRef.current &&
        !pickerContainerRef.current.contains(target) &&
        (!dropdownRef.current || !dropdownRef.current.contains(target))
      ) {
        setDropdownOpen(false);
      }
    };
    window.addEventListener("resize", updateDropdownPosition);
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      window.removeEventListener("resize", updateDropdownPosition);
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [dropdownOpen, updateDropdownPosition]);

  const trimmedQuery = query.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();
  const typedDomain = useMemo(
    () => (/\.exe$/i.test(trimmedQuery) ? "" : normalizeSiteHost(trimmedQuery)),
    [trimmedQuery]
  );

  const isExactApp = useCallback(
    (app: InstalledAppEntry) =>
      [app.name, app.appId].some((value) => value?.toLowerCase() === normalizedQuery),
    [normalizedQuery]
  );

  const filteredInstalledApps = useMemo(() => {
    if (!normalizedQuery) {
      return rankInstalledRuleApps(installedApps).slice(0, MAX_DEFAULT_ITEMS_PER_SECTION);
    }
    return installedApps
      .filter((app) =>
        [app.name, app.appId].some((value) => value?.toLowerCase().includes(normalizedQuery))
      )
      .sort((a, b) => Number(isExactApp(b)) - Number(isExactApp(a)));
  }, [installedApps, normalizedQuery, isExactApp]);

  const filteredWebsites = useMemo(() => {
    const matches = normalizedQuery
      ? POPULAR_RULE_WEBSITES.filter(
          (host) => host.includes(normalizedQuery) && host !== typedDomain
        )
      : [...POPULAR_RULE_WEBSITES];
    return normalizedQuery ? matches : matches.slice(0, MAX_DEFAULT_ITEMS_PER_SECTION);
  }, [normalizedQuery, typedDomain]);

  // Unified flat list for deterministic ArrowDown / ArrowUp / Enter keyboard navigation.
  const options: ComboboxOption[] = useMemo(() => {
    const typedSite: ComboboxOption[] = typedDomain
      ? [{ key: `typed-site-${typedDomain}`, section: "typedSite", host: typedDomain }]
      : [];
    const installed = filteredInstalledApps.map((app): ComboboxOption => ({
      key: `installed-${app.appId || app.name}-${app.name}`,
      section: "installed",
      app,
    }));
    const hasExactApp = filteredInstalledApps.some(isExactApp);
    // An installed app can be named like a website ("zoom.us").
    const items = hasExactApp ? [...installed, ...typedSite] : [...typedSite, ...installed];
    for (const host of filteredWebsites) {
      items.push({ key: `site-${host}`, section: "websites", host });
    }
    if (trimmedQuery && !hasExactApp && !/^https?:\/\//i.test(trimmedQuery)) {
      items.push({ key: `manual-app-${trimmedQuery}`, section: "manualApp", name: trimmedQuery });
    }
    return items;
  }, [typedDomain, filteredInstalledApps, filteredWebsites, trimmedQuery, isExactApp]);

  useEffect(() => {
    setHighlightedIndex(0);
  }, [query, options.length]);

  useEffect(() => {
    if (!dropdownOpen) return;
    const activeEl = document.getElementById(`${listboxId}-opt-${highlightedIndex}`);
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [dropdownOpen, highlightedIndex, listboxId]);

  const languageOptions: LanguageOption[] = useMemo(
    () => [
      { value: "", label: t("toneStyle.rules.overrides.globalDefault"), flag: "" },
      ...registry.languages.map(({ code, label, flag }) => ({ value: code, label, flag })),
    ],
    [t]
  );

  const translationOptions: LanguageOption[] = useMemo(
    () => [
      { value: "", label: t("toneStyle.rules.overrides.globalDefault"), flag: "" },
      { value: "off", label: t("toneStyle.rules.overrides.forceOff"), flag: "" },
      ...registry.languages
        .filter(({ code }) => code !== "auto")
        .map(({ code, label, flag }) => ({ value: code, label, flag })),
    ],
    [t]
  );

  const activeOverrideCount =
    (language ? 1 : 0) +
    (translationTarget ? 1 : 0) +
    (pasteChoice !== "default" ? 1 : 0) +
    (pasteChoice !== "clipboard" && keepInClipboard ? 1 : 0);

  const duplicateRule = useMemo(() => {
    if (!selectedTarget) return null;
    const key = ruleTargetKey(selectedTarget.match);
    return (
      existingRules.find((item) => item.id !== rule?.id && ruleTargetKey(item.match) === key) ??
      null
    );
  }, [selectedTarget, existingRules, rule?.id]);

  const selectApp = (app: InstalledAppEntry) => {
    setSelectedTarget({
      name: app.name,
      match: {
        kind: "app",
        ...(app.appId ? { appId: app.appId } : {}),
        appName: app.name,
      },
    });
    setQuery("");
    setDropdownOpen(false);
  };

  const selectManualApp = (name: string) => {
    const clean = name.trim();
    if (!clean) return;
    setSelectedTarget({
      name: clean,
      match: { kind: "app", appName: clean },
    });
    setQuery("");
    setDropdownOpen(false);
  };

  const selectSite = (host: string) => {
    const clean = normalizeSiteHost(host);
    if (!clean) return;
    setSelectedTarget({
      name: clean,
      match: { kind: "site", urlHost: clean },
    });
    setQuery("");
    setDropdownOpen(false);
  };

  const selectOption = (option: ComboboxOption) => {
    if (option.section === "typedSite" || option.section === "websites") {
      selectSite(option.host);
    } else if (option.section === "installed") {
      selectApp(option.app);
    } else {
      selectManualApp(option.name);
    }
  };

  const clearTarget = () => {
    setSelectedTarget(null);
    setQuery("");
    setDropdownOpen(true);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  // Counts the trimmed text Save keeps. normalizeAppRules would silently cut anything longer.
  const customLength = customInstruction.trim().length;
  const customTooLong = styleMode === "custom" && customLength > MAX_CUSTOM_STYLE_LENGTH;

  const hasEffect =
    styleMode === "raw" ||
    styleMode === "preset" ||
    (styleMode === "custom" && customLength > 0) ||
    (styleMode === "inherit" && activeOverrideCount > 0);

  const canSave = Boolean(selectedTarget) && !duplicateRule && hasEffect && !customTooLong;

  const saveHint = !selectedTarget
    ? t("toneStyle.rules.dialog.targetNeededHint")
    : customTooLong
      ? t("toneStyle.rules.dialog.customTooLongHint", { max: MAX_CUSTOM_STYLE_LENGTH })
      : duplicateRule || hasEffect
        ? null
        : styleMode === "inherit"
          ? t("toneStyle.rules.dialog.inheritNeedsOverrideHint")
          : activeOverrideCount > 0
            ? t("toneStyle.rules.dialog.customEmptyHint")
            : t("toneStyle.rules.dialog.customNeededHint");

  const draftStyle: AppRuleStyle =
    styleMode === "preset"
      ? { mode: "preset", tone: presetTone }
      : styleMode === "custom"
        ? { mode: "custom", instruction: customInstruction.trim() }
        : { mode: styleMode };
  const draftOverrides: AppRuleOverrides = {
    ...(language ? { language } : {}),
    ...(translationTarget ? { translationTarget } : {}),
    ...(pasteChoice !== "default" ? { autoPaste: pasteChoice === "autopaste" } : {}),
    ...(pasteChoice !== "clipboard" && keepInClipboard ? { keepInClipboard: true } : {}),
  };
  const draftChanged =
    JSON.stringify([draftStyle, draftOverrides]) !==
    JSON.stringify([rule?.style ?? { mode: "custom", instruction: "" }, rule?.overrides ?? {}]);

  const handleSave = () => {
    if (!selectedTarget || !canSave) return;
    onSave({
      id: rule?.id ?? `rule-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      enabled: rule ? rule.enabled : true,
      name: selectedTarget.name,
      match: selectedTarget.match,
      style: draftStyle,
      ...(Object.keys(draftOverrides).length > 0 ? { overrides: draftOverrides } : {}),
    });
    onOpenChange(false);
  };

  const editDuplicate = () => {
    if (duplicateRule) onEditExisting?.(duplicateRule);
  };

  const showCleanupOffStyleWarning =
    !useCleanupModel && (styleMode === "preset" || styleMode === "custom");

  const translationRoute =
    translationTarget && translationTarget !== "off"
      ? ruleTranslationRoute(translationTarget)
      : null;
  const translationModeLabel =
    translationRoute && MODE_LABEL_KEYS[translationRoute.displayProvider];

  const optionLabel = (option: ComboboxOption): ReactNode => {
    switch (option.section) {
      case "typedSite":
        return (
          <BidiInterpolatedText
            text={t("toneStyle.rules.dialog.matchWebsite", { host: BIDI_VALUE_TOKEN })}
            value={option.host}
            dir="ltr"
          />
        );
      case "installed":
        return <bdi>{option.app.name}</bdi>;
      case "websites":
        return <bdi dir="ltr">{option.host}</bdi>;
      case "manualApp":
        return (
          <BidiInterpolatedText
            text={t("toneStyle.rules.dialog.matchCustomApp", { name: BIDI_VALUE_TOKEN })}
            value={option.name}
            dir="auto"
          />
        );
    }
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          ref={setDialogNode}
          onOpenAutoFocus={(event) => {
            // Keep dropdown closed on open (Add) and avoid focusing the Clear X button (Edit).
            event.preventDefault();
            dialogContentRef.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (
              escapeClearsTarget(event) ||
              document.querySelector('[data-language-selector-open="true"]')
            ) {
              event.preventDefault();
              return;
            }
            if (dropdownOpenRef.current) {
              event.preventDefault();
              setDropdownOpen(false);
            }
          }}
          className="flex max-h-[calc(100vh-32px)] max-w-[500px] flex-col gap-0 p-0"
        >
          {/* Fixed Header */}
          <div className="shrink-0 px-5 pt-5 pb-4 pe-12">
            <DialogTitle className="text-[15px] font-medium! tracking-normal! text-primary">
              {rule ? t("toneStyle.rules.dialog.editTitle") : t("toneStyle.rules.dialog.addTitle")}
            </DialogTitle>
            <DialogDescription className="mt-1 text-xs text-secondary">
              {t("toneStyle.rules.dialog.subtitle")}
            </DialogDescription>
          </div>

          {/* Scrollable Body */}
          <div
            className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 pb-5"
            onScroll={() => {
              if (dropdownOpen) setDropdownOpen(false);
            }}
          >
            {/* Unified App or Website Combobox */}
            <div ref={pickerContainerRef} className="space-y-1.5">
              {selectedTarget ? (
                <span className="block text-xs font-medium text-primary">
                  {t("toneStyle.rules.dialog.targetLabel")}
                </span>
              ) : (
                <label htmlFor={targetInputId} className="block text-xs font-medium text-primary">
                  {t("toneStyle.rules.dialog.targetLabel")}
                </label>
              )}

              {selectedTarget ? (
                <div className="flex h-9 items-center justify-between gap-2 rounded-lg border border-default bg-surface-secondary/50 px-3 text-xs">
                  <span className="flex min-w-0 items-center gap-2">
                    {selectedTarget.match.kind === "site" ? (
                      <Globe className="size-3.5 shrink-0 text-secondary" />
                    ) : (
                      <Monitor className="size-3.5 shrink-0 text-secondary" />
                    )}
                    <span dir="auto" className="truncate font-medium text-primary">
                      {selectedTarget.name}
                    </span>
                    <span className="shrink-0 text-secondary">
                      ·{" "}
                      {selectedTarget.match.kind === "site"
                        ? t("toneStyle.rules.kind.site")
                        : t("toneStyle.rules.kind.app")}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={clearTarget}
                    aria-label={t("toneStyle.rules.dialog.clearTarget")}
                    className="rounded p-0.5 text-secondary outline-none hover:bg-state-hover hover:text-primary focus-visible:ring-2 focus-visible:ring-focus/30"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              ) : (
                <div
                  ref={comboboxBoxRef}
                  className="relative flex h-9 items-center gap-2 rounded-lg border border-default bg-surface-primary px-3 transition-colors focus-within:border-focus"
                >
                  <input
                    ref={inputRef}
                    id={targetInputId}
                    type="text"
                    dir="auto"
                    role="combobox"
                    aria-expanded={dropdownOpen}
                    aria-controls={listboxId}
                    aria-autocomplete="list"
                    aria-activedescendant={
                      dropdownOpen && options[highlightedIndex]
                        ? `${listboxId}-opt-${highlightedIndex}`
                        : undefined
                    }
                    autoComplete="off"
                    value={query}
                    onClick={() => setDropdownOpen(true)}
                    onChange={(event) => {
                      setQuery(event.target.value);
                      setDropdownOpen(true);
                    }}
                    onBlur={(event) => {
                      const nextTarget = event.relatedTarget as Node | null;
                      if (
                        nextTarget &&
                        (pickerContainerRef.current?.contains(nextTarget) ||
                          dropdownRef.current?.contains(nextTarget))
                      ) {
                        return;
                      }
                      setDropdownOpen(false);
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return;
                      if (event.key === "ArrowDown") {
                        event.preventDefault();
                        if (!dropdownOpen) {
                          setDropdownOpen(true);
                        } else if (options.length > 0) {
                          setHighlightedIndex((idx) => (idx + 1) % options.length);
                        }
                      } else if (event.key === "ArrowUp") {
                        event.preventDefault();
                        if (dropdownOpen && options.length > 0) {
                          setHighlightedIndex((idx) => (idx - 1 + options.length) % options.length);
                        }
                      } else if (event.key === "Tab") {
                        setDropdownOpen(false);
                      } else if (event.key === "Enter") {
                        if (dropdownOpen && options[highlightedIndex]) {
                          event.preventDefault();
                          selectOption(options[highlightedIndex]);
                        } else if (typedDomain) {
                          event.preventDefault();
                          selectSite(typedDomain);
                        } else if (trimmedQuery) {
                          event.preventDefault();
                          selectManualApp(trimmedQuery);
                        }
                      }
                    }}
                    placeholder={t("toneStyle.rules.dialog.targetPlaceholder")}
                    className="input-inline h-full min-w-0 flex-1 bg-transparent text-xs text-primary placeholder:text-tertiary outline-none"
                  />
                  <ChevronDown
                    aria-hidden="true"
                    className="pointer-events-none size-3.5 shrink-0 text-secondary"
                  />

                  {dropdownOpen &&
                    portalTarget &&
                    createPortal(
                      <div
                        ref={dropdownRef}
                        id={listboxId}
                        role="listbox"
                        style={{
                          position: "fixed",
                          top: `${dropdownPos.top}px`,
                          left: `${dropdownPos.left}px`,
                          width: `${dropdownPos.width}px`,
                        }}
                        className="z-50 max-h-60 overflow-y-auto rounded-xl border border-default bg-surface-primary py-1 shadow-xl"
                      >
                        {appsLoading && installedApps.length === 0 && (
                          <div className="px-3 py-2 text-xs text-secondary">
                            {t("common.loading")}
                          </div>
                        )}
                        {options.map((option, index) => {
                          const { section } = option;
                          const startsSection = options[index - 1]?.section !== section;
                          return (
                            <Fragment key={option.key}>
                              {startsSection &&
                                (section === "installed" || section === "websites") && (
                                  <div className="px-3 pt-1.5 pb-1 text-[11px] font-medium text-secondary">
                                    {t(`toneStyle.rules.dialog.${section}`)}
                                  </div>
                                )}
                              <TargetOption
                                id={`${listboxId}-opt-${index}`}
                                kind={
                                  section === "typedSite" || section === "websites" ? "site" : "app"
                                }
                                active={highlightedIndex === index}
                                onHighlight={() => setHighlightedIndex(index)}
                                onSelect={() => selectOption(option)}
                                className={cn(
                                  section === "typedSite" && "py-2 font-medium text-brand",
                                  section === "manualApp" && "mt-1 border-t border-default/60 py-2"
                                )}
                              >
                                {optionLabel(option)}
                              </TargetOption>
                            </Fragment>
                          );
                        })}
                      </div>,
                      portalTarget
                    )}
                </div>
              )}

              {selectedTarget?.match.kind === "site" && (
                <p className="pt-0.5 text-xs text-secondary">
                  {t("toneStyle.rules.dialog.websiteHint")}
                </p>
              )}

              {duplicateRule && (
                <InfoBox
                  variant="warning"
                  className="mt-2 flex items-center justify-between gap-3 p-2.5"
                >
                  <p className="text-xs text-primary">
                    <BidiInterpolatedText
                      text={t("toneStyle.rules.dialog.duplicateTarget", {
                        name: BIDI_VALUE_TOKEN,
                      })}
                      value={duplicateRule.name}
                      dir={duplicateRule.match.kind === "site" ? "ltr" : "auto"}
                    />
                  </p>
                  {onEditExisting && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => (draftChanged ? setConfirmingDiscard(true) : editDuplicate())}
                      className="h-7 shrink-0 px-2.5 text-xs"
                    >
                      {t("toneStyle.rules.edit")}
                    </Button>
                  )}
                </InfoBox>
              )}
            </div>

            <hr className="border-default/70" />

            {/* Writing style */}
            <div className="space-y-2.5">
              <span className="block text-xs font-medium text-primary">
                {t("toneStyle.rules.dialog.writingStyle")}
              </span>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {(
                  [
                    { id: "inherit", label: "inherit", sub: "inheritSub" },
                    { id: "preset", label: "preset", sub: "presetSub" },
                    { id: "custom", label: "custom", sub: "customSub" },
                    { id: "raw", label: "raw", sub: "rawSub" },
                  ] as const
                ).map((option) => {
                  const active = styleMode === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setStyleMode(option.id)}
                      className={cn(
                        "flex min-w-0 flex-col items-start rounded-xl border p-2 text-start transition-colors outline-none focus-visible:ring-2 focus-visible:ring-focus/30",
                        active
                          ? "border-brand-solid bg-brand-solid/10 dark:bg-brand-solid/15"
                          : "border-default bg-surface-secondary/40 hover:bg-surface-secondary/70"
                      )}
                    >
                      <span className="w-full text-xs font-medium text-primary">
                        {t(`toneStyle.rules.styleModes.${option.label}`)}
                      </span>
                      <span className="mt-0.5 w-full text-[11px] text-secondary">
                        {t(`toneStyle.rules.styleModes.${option.sub}`)}
                      </span>
                    </button>
                  );
                })}
              </div>

              {showCleanupOffStyleWarning && (
                <InfoBox variant="warning" className="p-2.5">
                  <p className="text-xs text-primary">
                    {t("toneStyle.rules.dialog.cleanupOffHint")}
                  </p>
                </InfoBox>
              )}

              {styleMode === "preset" && (
                <div className="grid grid-cols-2 gap-2 pt-1">
                  {ALL_DICTATION_TONES.map((tone) => {
                    const selected = presetTone === tone;
                    return (
                      <button
                        key={tone}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setPresetTone(tone)}
                        className={cn(
                          "flex h-8 min-w-0 items-center gap-2 rounded-lg border px-2.5 text-start text-xs text-primary transition-colors outline-none focus-visible:ring-2 focus-visible:ring-focus/30",
                          selected
                            ? "border-transparent bg-brand-solid/12 dark:bg-brand-solid/15"
                            : "border-default hover:bg-surface-secondary/50"
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            "flex size-3 shrink-0 items-center justify-center rounded-full border",
                            selected ? "border-brand-solid bg-brand-solid" : "border-hover"
                          )}
                        >
                          {selected && <span className="size-1 rounded-full bg-text-on-solid" />}
                        </span>
                        <span className="truncate">{t(`toneStyle.tones.${tone}`)}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {styleMode === "custom" && (
                <div className="space-y-2 pt-1">
                  <Textarea
                    id={customStyleId}
                    dir="auto"
                    rows={3}
                    aria-invalid={customTooLong}
                    aria-label={t("toneStyle.rules.dialog.writingStyle")}
                    value={customInstruction}
                    onChange={(event) => setCustomInstruction(event.target.value)}
                    placeholder={t("toneStyle.rules.dialog.customPlaceholder")}
                    className="min-h-[72px] resize-none text-xs"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs text-secondary">
                        {t("toneStyle.rules.dialog.examplesLabel")}
                      </span>
                      {STYLE_EXAMPLE_KEYS.map((key) => (
                        <button
                          key={key}
                          type="button"
                          onClick={() =>
                            setCustomInstruction(t(`toneStyle.rules.examplePrompts.${key}`))
                          }
                          className="rounded-md border border-default bg-surface-secondary/50 px-2 py-0.5 text-xs text-secondary transition-colors outline-none hover:border-hover hover:text-primary focus-visible:ring-2 focus-visible:ring-focus/30"
                        >
                          {t(`toneStyle.rules.examples.${key}`)}
                        </button>
                      ))}
                    </div>
                    {customLength > MAX_CUSTOM_STYLE_LENGTH - 80 && (
                      <span
                        className={cn(
                          "text-[11px] tabular-nums",
                          customTooLong ? "text-red" : "text-secondary"
                        )}
                      >
                        {customLength}/{MAX_CUSTOM_STYLE_LENGTH}
                      </span>
                    )}
                  </div>
                  {localCleanup && (
                    <InfoBox variant="warning" className="p-2.5">
                      <p className="text-xs text-primary">
                        {t("toneStyle.rules.customStyleLimited")}
                      </p>
                    </InfoBox>
                  )}
                </div>
              )}

              {styleMode === "raw" && (
                <p className="rounded-xl bg-surface-secondary/60 px-3 py-2 text-xs text-secondary">
                  {t("toneStyle.rules.dialog.rawDescription")}
                </p>
              )}
            </div>

            {/* Collapsible More overrides */}
            <div className="overflow-hidden rounded-xl border border-default bg-surface-secondary/40">
              <button
                type="button"
                aria-expanded={overridesOpen}
                onClick={() => setOverridesOpen((openState) => !openState)}
                className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-start text-xs transition-colors outline-none hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus/30"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="font-medium text-primary">
                    {t("toneStyle.rules.overrides.title")}
                  </span>
                  <span className="truncate text-secondary">
                    {t("toneStyle.rules.overrides.summary")}
                  </span>
                  {activeOverrideCount > 0 && (
                    <span className="rounded-md bg-brand-solid/15 px-1.5 py-0.5 text-[11px] font-medium text-brand">
                      {activeOverrideCount}
                    </span>
                  )}
                </span>
                <ChevronDown
                  aria-hidden="true"
                  className={cn(
                    "size-3.5 shrink-0 text-secondary transition-transform",
                    overridesOpen && "rotate-180"
                  )}
                />
              </button>

              {overridesOpen && (
                <div className="space-y-3 border-t border-default/70 px-3.5 pt-3 pb-3.5">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-xs text-primary">
                      {t("toneStyle.rules.overrides.language")}
                    </span>
                    <div className="w-48">
                      <LanguageSelector
                        value={language}
                        onChange={setLanguage}
                        options={languageOptions}
                        ariaLabel={t("toneStyle.rules.overrides.language")}
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    <span className="text-xs text-primary">
                      {t("toneStyle.rules.overrides.translation")}
                    </span>
                    <div className="w-48">
                      <LanguageSelector
                        value={translationTarget}
                        onChange={setTranslationTarget}
                        options={translationOptions}
                        ariaLabel={t("toneStyle.rules.overrides.translation")}
                      />
                    </div>
                  </div>

                  {translationRoute &&
                    (translationRoute.reachable ? (
                      <p className="text-xs text-secondary">
                        {t("toneStyle.rules.overrides.translationRunsOn", {
                          provider: translationModeLabel
                            ? t(`settingsPage.aiModels.modes.${translationModeLabel}`)
                            : getProviderDisplayName(translationRoute.displayProvider),
                        })}
                      </p>
                    ) : (
                      <InfoBox variant="warning" className="p-2.5">
                        <p className="text-xs text-primary">
                          {t("toneStyle.rules.overrides.translationUnavailable")}
                        </p>
                      </InfoBox>
                    ))}

                  <div className="space-y-2 pt-0.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs text-primary">
                        {t("toneStyle.rules.overrides.delivery")}
                      </span>
                      <div
                        role="group"
                        aria-label={t("toneStyle.rules.overrides.delivery")}
                        className="inline-flex rounded-lg border border-default bg-surface-primary p-0.5"
                      >
                        {(
                          [
                            { id: "default", key: "deliveryDefault" },
                            { id: "autopaste", key: "deliveryPaste" },
                            { id: "clipboard", key: "deliveryCopyOnly" },
                          ] as const
                        ).map((opt) => {
                          const active = pasteChoice === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              aria-pressed={active}
                              onClick={() => setPasteChoice(opt.id)}
                              className={cn(
                                "rounded-md px-2.5 py-1 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-focus/30",
                                active
                                  ? "bg-brand-solid/15 font-medium text-brand"
                                  : "text-secondary hover:text-primary"
                              )}
                            >
                              {t(`toneStyle.rules.overrides.${opt.key}`)}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {pasteChoice !== "clipboard" && (
                      <Checkbox
                        checked={keepInClipboard}
                        onChange={setKeepInClipboard}
                        className="py-1 text-xs! text-secondary"
                      >
                        {t("toneStyle.rules.overrides.keepInClipboard")}
                      </Checkbox>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Fixed Footer */}
          <div className="shrink-0 space-y-2.5 border-t border-default/60 px-5 py-3.5">
            {saveHint && (
              <p id={saveHintId} className="text-xs text-secondary">
                {saveHint}
              </p>
            )}
            <div className="flex items-center justify-between gap-2">
              {rule && onDelete ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    onDelete(rule.id);
                    onOpenChange(false);
                  }}
                  className="text-xs text-red hover:bg-red-surface hover:text-red"
                >
                  {t("common.delete")}
                </Button>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => onOpenChange(false)}
                  className="h-8 px-3.5 text-xs"
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={!canSave}
                  aria-describedby={saveHint ? saveHintId : undefined}
                  onClick={handleSave}
                  className="h-8 px-4 text-xs"
                >
                  {t("toneStyle.rules.dialog.saveRule")}
                </Button>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirmingDiscard}
        onOpenChange={setConfirmingDiscard}
        title={t("toneStyle.rules.dialog.discardTitle")}
        description={t("toneStyle.rules.dialog.discardDescription")}
        confirmText={t("toneStyle.rules.dialog.discard")}
        cancelText={t("toneStyle.rules.dialog.keepEditing")}
        variant="destructive"
        onConfirm={editDuplicate}
      />
    </>
  );
}
