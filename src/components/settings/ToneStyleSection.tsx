import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/button";
import { InfoBox } from "../ui/InfoBox";
import { SettingsPanel, SettingsPanelRow, SettingsRow } from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";
import { useToast } from "../ui/useToast";
import { Globe, Monitor, Plus } from "../icons";
import { cn } from "../lib/utils";
import { useSettingsStore } from "../../stores/settingsStore";
import { dismissToneStyleBanner } from "../../hooks/useToneStylePrompt";
import {
  MAX_APP_RULES,
  TONE_APP_CATEGORIES,
  TONE_OPTIONS,
  ruleTargetKey,
  type AppDictationRule,
  type ToneStyles,
} from "../../config/toneStyle";
import { getLanguageLabel } from "../../utils/languageSupport";
import { AppMarkStack } from "../toneStyle/toneStyleVisuals";
import { CATEGORY_APP_MARKS } from "../toneStyle/appMarks";
import {
  cleanupMayIgnoreCustomStyles,
  dictationCleanupHasModel,
  turnOnDictationCleanup,
} from "../toneStyle/dictationCleanup";
import AppRuleDialog from "../toneStyle/AppRuleDialog";

interface ToneStyleSectionProps {
  onOpenCleanupSettings: () => void;
}

function localizedLanguageName(code: string, uiLanguage: string, autoLabel: string): string {
  if (code === "auto") return autoLabel;
  try {
    const display = new Intl.DisplayNames([uiLanguage], { type: "language" });
    return display.of(code) || getLanguageLabel(code);
  } catch {
    return getLanguageLabel(code);
  }
}

export default function ToneStyleSection({ onOpenCleanupSettings }: ToneStyleSectionProps) {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const savedStyles = useSettingsStore((s) => s.toneStyles);
  const appRules = useSettingsStore((s) => s.appDictationRules);
  const toneStyleEnabled = useSettingsStore((s) => s.toneStyleEnabled);
  const useCleanupModel = useSettingsStore((s) => s.useCleanupModel);
  const hasCustomCleanupPrompt = useSettingsStore((s) => !!s.customPrompts.cleanup);
  const mayIgnoreCustomStyles = useSettingsStore(cleanupMayIgnoreCustomStyles);
  const [draft, setDraft] = useState<ToneStyles>(savedStyles);
  const [ruleDialogOpen, setRuleDialogOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<AppDictationRule | null>(null);

  // Keep draft synced when savedStyles updates from another window or ToneStyleSetupDialog.
  useEffect(() => {
    setDraft(savedStyles);
  }, [savedStyles]);

  const canSave =
    toneStyleEnabled &&
    TONE_APP_CATEGORIES.some((category) => draft[category] !== savedStyles[category]);

  const hasRuleStyles = appRules.some(
    ({ enabled, style }) => enabled && (style.mode === "preset" || style.mode === "custom")
  );

  const hasCustomStyles = appRules.some(({ enabled, style }) => enabled && style.mode === "custom");

  const atRuleLimit = appRules.length >= MAX_APP_RULES;

  const save = () => {
    useSettingsStore.getState().setToneStyles(draft);
    toast({ title: t("toneStyle.settings.saved") });
  };

  const openAddRule = () => {
    if (atRuleLimit) return;
    setEditingRule(null);
    setRuleDialogOpen(true);
  };

  const openEditRule = (rule: AppDictationRule) => {
    setEditingRule(rule);
    setRuleDialogOpen(true);
  };

  const saveAppRule = (nextRule: AppDictationRule) => {
    const exists = appRules.some((r) => r.id === nextRule.id);
    const updated = exists
      ? appRules.map((r) => (r.id === nextRule.id ? nextRule : r))
      : [nextRule, ...appRules];
    useSettingsStore.getState().setAppDictationRules(updated);
    toast({ title: t("toneStyle.rules.saved") });
  };

  const toggleAppRule = (ruleId: string, enabled: boolean) => {
    const updated = appRules.map((r) => (r.id === ruleId ? { ...r, enabled } : r));
    useSettingsStore.getState().setAppDictationRules(updated);
  };

  const deleteAppRule = (ruleId: string) => {
    const removed = appRules.find((r) => r.id === ruleId);
    const removedIndex = appRules.findIndex((r) => r.id === ruleId);
    const updated = appRules.filter((r) => r.id !== ruleId);
    useSettingsStore.getState().setAppDictationRules(updated);
    toast({
      title: t("toneStyle.rules.deleted"),
      duration: 6000,
      ...(removed
        ? {
            actions: [
              {
                label: t("toneStyle.rules.undo"),
                onClick: () => {
                  const current = useSettingsStore.getState().appDictationRules;
                  const removedKey = ruleTargetKey(removed.match);
                  if (
                    current.length >= MAX_APP_RULES ||
                    current.some(
                      (r) => r.id === removed.id || ruleTargetKey(r.match) === removedKey
                    )
                  ) {
                    return;
                  }
                  const restored = [...current];
                  restored.splice(Math.min(removedIndex, restored.length), 0, removed);
                  useSettingsStore.getState().setAppDictationRules(restored);
                },
              },
            ],
          }
        : {}),
    });
  };

  const summarizeRule = (rule: AppDictationRule): string => {
    const parts: string[] = [];
    const autoLabel = t("toneStyle.rules.summary.autoLanguage");
    if (rule.style.mode === "preset") {
      parts.push(t(`toneStyle.tones.${rule.style.tone}`));
    } else if (rule.style.mode === "custom") {
      parts.push(t("toneStyle.rules.summary.customStyle"));
    } else if (rule.style.mode === "raw") {
      parts.push(t("toneStyle.rules.summary.raw"));
    }
    if (rule.overrides?.language) {
      parts.push(localizedLanguageName(rule.overrides.language, i18n.language, autoLabel));
    }
    if (rule.overrides?.translationTarget === "off") {
      parts.push(t("toneStyle.rules.summary.translationOff"));
    } else if (rule.overrides?.translationTarget) {
      parts.push(
        t("toneStyle.rules.summary.translateTo", {
          language: localizedLanguageName(
            rule.overrides.translationTarget,
            i18n.language,
            autoLabel
          ),
        })
      );
    }
    if (rule.overrides?.autoPaste === false) {
      parts.push(t("toneStyle.rules.summary.copyOnly"));
    } else if (rule.overrides?.autoPaste === true) {
      parts.push(t("toneStyle.rules.summary.autoPaste"));
    }
    if (rule.overrides?.autoPaste !== false && rule.overrides?.keepInClipboard) {
      parts.push(t("toneStyle.rules.summary.keepInClipboard"));
    }
    return parts.join(" · ") || t("toneStyle.rules.summary.defaultStyle");
  };

  // As in the setup dialog: cleanup without a usable model goes on to pick one.
  const turnOnCleanup = () => {
    turnOnDictationCleanup();
    if (!dictationCleanupHasModel()) onOpenCleanupSettings();
  };

  return (
    <div>
      <div className="mb-5">
        <h3 className="text-base font-normal! tracking-normal! text-primary">
          {t("toneStyle.title")}
        </h3>
        <p className="mt-1 text-[13px] text-secondary">{t("toneStyle.description")}</p>
      </div>

      {/* Off, cleanup keeps the speaker's own tone (the standard tone). */}
      <SettingsPanel className="mb-6">
        <SettingsPanelRow>
          <SettingsRow
            label={t("toneStyle.settings.enabled")}
            description={t("toneStyle.settings.enabledDescription")}
          >
            <Toggle
              checked={toneStyleEnabled}
              onChange={(enabled) => {
                useSettingsStore.getState().setToneStyleEnabled(enabled);
                if (enabled) dismissToneStyleBanner();
              }}
              ariaLabel={t("toneStyle.settings.enabled")}
            />
          </SettingsRow>
        </SettingsPanelRow>
      </SettingsPanel>

      {/* Tones only shape what cleanup writes. */}
      {toneStyleEnabled && !useCleanupModel && (
        <InfoBox variant="warning" className="mb-6 flex items-center justify-between gap-4 p-3">
          <p className="text-[13px] text-primary">{t("toneStyle.settings.cleanupOff")}</p>
          <Button variant="outline" size="sm" className="shrink-0" onClick={turnOnCleanup}>
            {t("toneStyle.settings.turnOnCleanup")}
          </Button>
        </InfoBox>
      )}

      {/* A global custom cleanup prompt takes no category tone; explicit app rules still apply. */}
      {toneStyleEnabled && useCleanupModel && hasCustomCleanupPrompt && (
        <InfoBox variant="warning" className="mb-6 p-3">
          <p className="text-[13px] text-primary">
            {appRules.length > 0
              ? t("toneStyle.settings.customPromptWithRules")
              : t("toneStyle.settings.customPrompt")}
          </p>
        </InfoBox>
      )}

      <div className={cn(!toneStyleEnabled && "pointer-events-none opacity-50")}>
        <div className="space-y-6">
          {TONE_APP_CATEGORIES.map((category) => {
            const title = t(`toneStyle.categories.${category}.title`);
            return (
              <section key={category}>
                <div className="mb-4 flex items-center gap-3">
                  <AppMarkStack marks={CATEGORY_APP_MARKS[category].settings} size={22} />
                  <h4 className="text-[15px] font-normal! tracking-normal! text-primary">
                    {title}
                  </h4>
                </div>
                <div role="group" aria-label={title} className="grid grid-cols-3 gap-4">
                  {TONE_OPTIONS[category].map((tone) => {
                    const selected = draft[category] === tone;
                    return (
                      <button
                        key={tone}
                        type="button"
                        aria-pressed={selected}
                        disabled={!toneStyleEnabled}
                        onClick={() => setDraft((current) => ({ ...current, [category]: tone }))}
                        className={cn(
                          "flex h-[34px] items-center gap-2.5 rounded-[9px] border px-3 text-start text-[13px] text-primary transition-colors",
                          "outline-none focus-visible:ring-2 focus-visible:ring-focus/30",
                          selected
                            ? "border-transparent bg-brand-solid/12 dark:bg-brand-solid/15"
                            : "border-default hover:bg-surface-secondary/50"
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            "flex size-3.5 shrink-0 items-center justify-center rounded-full border",
                            selected ? "border-brand-solid bg-brand-solid" : "border-hover"
                          )}
                        >
                          {selected && <span className="size-1.5 rounded-full bg-text-on-solid" />}
                        </span>
                        {t(`toneStyle.tones.${tone}`)}
                      </button>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>

        <div className="mt-6 flex justify-end">
          <Button
            variant={canSave ? "default" : "secondary"}
            className="h-8 border-transparent px-4 text-[13px] disabled:opacity-100 disabled:text-secondary/60"
            disabled={!canSave}
            onClick={save}
          >
            {t("toneStyle.settings.saveChanges")}
          </Button>
        </div>
      </div>

      {/* App & website rules stay independently usable even when category tones are off. */}
      <section className="mt-7 border-t border-default/70 pt-6">
        <div className="mb-4 flex items-start justify-between gap-4">
          <div>
            <h4 className="text-[15px] font-normal! tracking-normal! text-primary">
              {t("toneStyle.rules.title")}
            </h4>
            <p className="mt-1 text-xs text-secondary">{t("toneStyle.rules.description")}</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={atRuleLimit}
            onClick={openAddRule}
            className="h-8 shrink-0 gap-1.5 px-3 text-xs"
          >
            <Plus className="size-3.5" />
            {t("toneStyle.rules.addRule")}
          </Button>
        </div>

        {atRuleLimit && (
          <p className="mb-3 text-xs text-secondary">
            {t("toneStyle.rules.limitReached", { max: MAX_APP_RULES })}
          </p>
        )}

        {/* With tones on, the notices above say this for both. */}
        {!toneStyleEnabled && hasRuleStyles && !useCleanupModel && (
          <InfoBox variant="warning" className="mb-3 flex items-center justify-between gap-4 p-3">
            <p className="text-xs text-primary">{t("toneStyle.rules.cleanupOff")}</p>
            <Button variant="outline" size="sm" className="shrink-0" onClick={turnOnCleanup}>
              {t("toneStyle.settings.turnOnCleanup")}
            </Button>
          </InfoBox>
        )}
        {!toneStyleEnabled && hasRuleStyles && useCleanupModel && hasCustomCleanupPrompt && (
          <InfoBox variant="warning" className="mb-3 p-3">
            <p className="text-xs text-primary">{t("toneStyle.rules.customPrompt")}</p>
          </InfoBox>
        )}
        {hasCustomStyles && mayIgnoreCustomStyles && (
          <InfoBox variant="warning" className="mb-3 p-3">
            <p className="text-xs text-primary">{t("toneStyle.rules.customStyleLimited")}</p>
          </InfoBox>
        )}

        {appRules.length === 0 ? (
          <div className="rounded-lg border border-dashed border-default bg-surface-secondary/30 px-4 py-6 text-center">
            <p className="text-xs font-medium text-primary">{t("toneStyle.rules.emptyTitle")}</p>
            <p className="mx-auto mt-1 max-w-sm text-xs text-secondary">
              {t("toneStyle.rules.emptyDescription")}
            </p>
          </div>
        ) : (
          <SettingsPanel>
            {appRules.map((rule) => (
              <SettingsPanelRow key={rule.id}>
                <div
                  className={cn(
                    "flex items-center justify-between gap-3 transition-opacity",
                    !rule.enabled && "opacity-55"
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-default bg-surface-secondary/60 text-secondary">
                      {rule.match.kind === "site" ? (
                        <Globe className="size-4" />
                      ) : (
                        <Monitor className="size-4" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium text-primary">
                        <bdi dir={rule.match.kind === "site" ? "ltr" : "auto"}>{rule.name}</bdi>
                      </span>
                      <span className="mt-0.5 block truncate text-xs text-secondary">
                        {summarizeRule(rule)}
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => openEditRule(rule)}
                      className="h-7 px-2.5 text-xs"
                    >
                      {t("toneStyle.rules.edit")}
                    </Button>
                    <Toggle
                      checked={rule.enabled}
                      onChange={(enabled) => toggleAppRule(rule.id, enabled)}
                      ariaLabel={t("toneStyle.rules.toggleRule", { name: rule.name })}
                    />
                  </div>
                </div>
              </SettingsPanelRow>
            ))}
          </SettingsPanel>
        )}
      </section>

      <AppRuleDialog
        open={ruleDialogOpen}
        onOpenChange={setRuleDialogOpen}
        rule={editingRule}
        existingRules={appRules}
        useCleanupModel={useCleanupModel}
        mayIgnoreCustomStyles={mayIgnoreCustomStyles}
        onSave={saveAppRule}
        onEditExisting={(existing) => setEditingRule(existing)}
        onDelete={deleteAppRule}
      />
    </div>
  );
}
