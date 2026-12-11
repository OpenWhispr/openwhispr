import { useRegistryVersion } from "../../hooks/useRegistryVersion";
import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  AudioLines,
  Brain,
  Check,
  ChevronRight,
  KeyRound,
  Minus,
  Server,
  Video,
} from "../icons";
import { useTranslation } from "react-i18next";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { usePolicySnapshot } from "../../hooks/usePolicy";
import {
  getParakeetModels,
  getWhisperModels,
  getTranscriptionProviders,
  modelRegistry,
} from "../../models/ModelRegistry";
import { normalizeLanguageTags } from "../../config/localSetup";
import type { OnboardingSetupMode } from "./flow";
import { localSetupLanguageLabel } from "./localSetupLabels";
import { getOnboardingSetupAvailability, hasAvailableOnboardingSetup } from "./setupEligibility";
import { BrandMark } from "./OnboardingShell";
import { LocalModelPolicyNotice } from "../ui/LocalModelPolicyNotice";
import { getLocalASROrganizations } from "../../helpers/localASROrganization";
import { getProviderIcon, isMonochromeProvider } from "@/utils/providerIcons";
import { cn } from "../lib/utils";
import apiSetupHero from "../../assets/onboarding-api-setup-hero.webp";

type SetupMode = Exclude<OnboardingSetupMode, null>;

// What the Local card quotes until OnboardingFlow has worked out the local setup.
const DEFAULT_LOCAL_SPACE_GB = 1;
const BRAND_BADGE_CLASS =
  "flex size-9 items-center justify-center rounded-full bg-gradient-to-b from-[#4079ed] to-[#244587] text-white";
const FOCUS_RING_CLASS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--onboarding-accent)_35%,transparent)]";

interface SetupChoiceStepProps {
  isSignedIn: boolean;
  agentAllowed: boolean;
  /** Minimum disk space the local setup needs for dictation, in whole GB. */
  localSpaceGb?: number;
  spokenLanguages?: string[];
  onSelect: (mode: SetupMode, options?: { selfHosted?: boolean }) => void;
  onRequestAuthentication: () => void;
}

interface MoreSetupOption {
  id: "byok" | "self-hosted";
  icon: typeof KeyRound;
  title: string;
  description: string;
}

type AccuracyContext =
  | { kind: "unset" }
  | { kind: "english" }
  | { kind: "singleNonEnglish"; language: string }
  | { kind: "multilingual" };

function resolveSetupChoiceAccuracyContext(
  spokenLanguages: string[] | undefined,
  uiLanguage: string
): AccuracyContext {
  const tags = normalizeLanguageTags(spokenLanguages ?? []);
  if (tags.length === 0) return { kind: "unset" };
  const nonEnglish = tags.filter((tag) => tag.split("-")[0].toLowerCase() !== "en");
  if (nonEnglish.length === 0) return { kind: "english" };
  if (nonEnglish.length === 1) {
    return {
      kind: "singleNonEnglish",
      language: localSetupLanguageLabel(nonEnglish, uiLanguage),
    };
  }
  return { kind: "multilingual" };
}

function PointRow({
  kind,
  accent = false,
  tabular = false,
  children,
}: {
  kind: "pro" | "tradeoff";
  accent?: boolean;
  tabular?: boolean;
  children: string;
}) {
  const Icon = kind === "pro" ? Check : Minus;
  const iconClass =
    kind === "pro"
      ? accent
        ? "text-[var(--onboarding-accent)]"
        : "text-[var(--onboarding-text-secondary)]"
      : "text-[var(--onboarding-text-tertiary)]";

  return (
    <li
      className={cn(
        "flex items-center gap-2 text-xs leading-[1.4]",
        kind === "tradeoff"
          ? "text-[var(--onboarding-text-secondary)]"
          : "text-[var(--onboarding-text-primary)]",
        tabular && "tabular-nums"
      )}
    >
      <Icon className={cn("size-3.5 shrink-0", iconClass)} strokeWidth={2} />
      <span className="min-w-0 truncate">{children}</span>
    </li>
  );
}

function SetupCard({
  featured = false,
  children,
}: {
  featured?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section
      className={cn(
        "relative flex min-h-[380px] w-[356px] shrink-0 flex-col justify-between gap-3.5 overflow-hidden rounded-2xl border bg-[var(--onboarding-surface)] px-4 pb-3.5 pt-4 text-start",
        featured
          ? "border-[color-mix(in_srgb,var(--onboarding-accent)_35%,var(--onboarding-control-border))]"
          : "border-[var(--onboarding-control-border)]"
      )}
    >
      {children}
    </section>
  );
}

function CardAction({
  brand = false,
  caption,
  onClick,
  children,
}: {
  brand?: boolean;
  caption?: string;
  onClick: () => void;
  children: string;
}) {
  return (
    <div className="relative z-10 flex flex-col items-center gap-1.5">
      <button
        type="button"
        onClick={onClick}
        className={cn(
          "onboarding-pressable w-full rounded-[38px] px-4 py-2 text-xs font-medium leading-[1.4]",
          FOCUS_RING_CLASS,
          brand
            ? "bg-[var(--onboarding-accent)] text-[var(--onboarding-accent-foreground)] hover:bg-[var(--onboarding-accent-hover)]"
            : "border border-[var(--onboarding-control-border)] text-[var(--onboarding-text-primary)] hover:bg-[var(--onboarding-surface-hover)]"
        )}
      >
        {children}
      </button>
      <span
        aria-hidden={caption ? undefined : true}
        className="h-3.5 text-center text-[11px] leading-[1.2] text-[var(--onboarding-text-tertiary)]"
      >
        {caption ?? "\u00a0"}
      </span>
    </div>
  );
}

export default function SetupChoiceStep({
  isSignedIn,
  agentAllowed,
  localSpaceGb = DEFAULT_LOCAL_SPACE_GB,
  spokenLanguages,
  onSelect,
  onRequestAuthentication,
}: SetupChoiceStepProps) {
  const registryVersion = useRegistryVersion();
  const { t, i18n } = useTranslation();
  const uiLanguage = i18n?.language ?? "en";
  const policy = usePolicySnapshot();
  // Unknown counts as supported, or a Parakeet-only policy would flash "unavailable"
  // on every device while the check runs.
  const [parakeetUnsupported, setParakeetUnsupported] = useState(false);
  useEffect(() => {
    let cancelled = false;
    window.electronAPI
      ?.checkParakeetInstallation?.()
      .then((capability) => {
        if (!cancelled) setParakeetUnsupported(capability.supported === false);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  const [showMore, setShowMore] = useState(false);

  const accuracyContext = useMemo(
    () => resolveSetupChoiceAccuracyContext(spokenLanguages, uiLanguage),
    [spokenLanguages, uiLanguage]
  );

  const cloudAccuracyLine =
    accuracyContext.kind === "singleNonEnglish"
      ? t("onboarding.rehaul.setupChoice.cloud.pros.accuracyLanguage", {
          language: accuracyContext.language,
        })
      : accuracyContext.kind === "multilingual"
        ? t("onboarding.rehaul.setupChoice.cloud.pros.accuracyMultilingual")
        : accuracyContext.kind === "english"
          ? t("onboarding.rehaul.setupChoice.cloud.pros.accuracyEnglish")
          : t("onboarding.rehaul.setupChoice.cloud.pros.accuracyUnset");

  const localAccuracyTradeoff =
    accuracyContext.kind === "singleNonEnglish"
      ? t("onboarding.rehaul.setupChoice.local.tradeoffs.accuracyLanguage", {
          language: accuracyContext.language,
        })
      : accuracyContext.kind === "multilingual"
        ? t("onboarding.rehaul.setupChoice.local.tradeoffs.accuracyMultilingual")
        : accuracyContext.kind === "english"
          ? t("onboarding.rehaul.setupChoice.local.tradeoffs.accuracyEnglish")
          : t("onboarding.rehaul.setupChoice.local.tradeoffs.accuracyUnset");

  const availability = getOnboardingSetupAvailability({
    policy,
    agentAllowed,
    transcriptionProviders: getTranscriptionProviders(),
    llmProviders: modelRegistry.getCloudProviders(),
    supportedLocalTranscriptionModels: [
      ...Object.keys(getWhisperModels()),
      ...(parakeetUnsupported ? [] : Object.keys(getParakeetModels())),
    ].map((id) => ({ id })),
  });
  const {
    cloud: cloudAllowed,
    local: localAllowed,
    byok: byokAllowed,
    selfHosted: selfHostedAllowed,
  } = availability;
  const moreOptionsAllowed = byokAllowed || selfHostedAllowed;

  const chooseCloud = () => {
    if (isSignedIn) onSelect("cloud");
    else onRequestAuthentication();
  };

  const moreSetupOptions: MoreSetupOption[] = [];
  if (byokAllowed) {
    moreSetupOptions.push({
      id: "byok",
      icon: KeyRound,
      title: t("onboarding.rehaul.setupChoice.byok.title"),
      description: t("onboarding.rehaul.setupChoice.byok.description"),
    });
  }
  if (selfHostedAllowed) {
    moreSetupOptions.push({
      id: "self-hosted",
      icon: Server,
      title: t("onboarding.rehaul.setupChoice.moreOptions.selfHosted.title"),
      description: t("onboarding.rehaul.setupChoice.moreOptions.selfHosted.description"),
    });
  }

  if (!hasAvailableOnboardingSetup(availability)) {
    return (
      <div
        role="alert"
        className="mx-auto mt-8 flex w-full max-w-md flex-col items-center rounded-2xl border border-[var(--onboarding-control-border)] bg-[var(--onboarding-surface)] px-6 py-8 text-center"
      >
        <span className="flex size-10 items-center justify-center rounded-full bg-[var(--onboarding-surface-secondary)] text-[var(--onboarding-accent)]">
          <AlertCircle className="size-5" />
        </span>
        <h2 className="mt-4 text-base font-semibold text-[var(--onboarding-text-primary)]">
          {t("onboarding.rehaul.setupChoice.unavailable.title")}
        </h2>
        <p className="mt-2 text-sm leading-5 text-[var(--onboarding-text-secondary)]">
          {t("onboarding.rehaul.setupChoice.unavailable.description")}
        </p>
        <LocalModelPolicyNotice scope="transcription" hasSupportedModel={false} />
      </div>
    );
  }

  return (
    <div className="mx-auto mt-4 flex w-full flex-col items-center gap-3">
      {!localAllowed && <LocalModelPolicyNotice scope="transcription" hasSupportedModel={false} />}
      <div className="onboarding-stagger flex items-stretch justify-center gap-3.5">
        {cloudAllowed && (
          <SetupCard featured>
            <div
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[196px] bg-gradient-to-t from-[color-mix(in_srgb,var(--onboarding-accent)_9%,transparent)] to-transparent"
              aria-hidden="true"
            />
            <div className="relative z-10 flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <span className={BRAND_BADGE_CLASS}>
                  <BrandMark className="size-6" />
                </span>
                <span className="rounded-[47px] bg-[var(--onboarding-accent)] px-[9px] py-1 text-[10px] font-medium leading-[1.4] text-[var(--onboarding-accent-foreground)]">
                  {t("common.recommended")}
                </span>
              </div>

              <div className="flex flex-col gap-1">
                <h2 className="onboarding-card-title truncate text-[var(--onboarding-text-primary)]">
                  {t("onboarding.rehaul.setupChoice.cloud.title")}
                </h2>
                <p className="truncate text-[13px] leading-[1.4] text-[var(--onboarding-text-secondary)]">
                  {t("onboarding.rehaul.setupChoice.cloud.description")}
                </p>
              </div>

              <div className="flex flex-col gap-2.5">
                <ul className="flex flex-col gap-1.5">
                  <PointRow kind="pro" accent tabular>
                    {cloudAccuracyLine}
                  </PointRow>
                  <PointRow kind="pro" accent>
                    {t(
                      agentAllowed
                        ? "onboarding.rehaul.setupChoice.cloud.features.assistant"
                        : "onboarding.rehaul.setupChoice.cloud.features.screenAware"
                    )}
                  </PointRow>
                  <PointRow kind="pro" accent>
                    {t("onboarding.rehaul.setupChoice.cloud.features.fast")}
                  </PointRow>
                  <PointRow kind="pro" accent>
                    {t("onboarding.rehaul.setupChoice.cloud.features.sync")}
                  </PointRow>
                  <PointRow kind="pro" accent>
                    {t("onboarding.rehaul.setupChoice.cloud.features.privacy")}
                  </PointRow>
                </ul>

                <div className="border-t border-[color-mix(in_srgb,var(--onboarding-accent)_18%,var(--onboarding-control-border))] pt-2.5">
                  <p className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--onboarding-accent)]">
                    {t("onboarding.rehaul.setupChoice.cloud.freePlan.heading")}
                  </p>
                  <ul className="mt-1.5 flex flex-col gap-1.5 text-xs leading-[1.4] text-[var(--onboarding-text-primary)] tabular-nums">
                    <li className="flex items-center gap-2">
                      <AudioLines
                        className="size-3.5 shrink-0 text-[var(--onboarding-accent)]"
                        strokeWidth={2}
                      />
                      <span className="min-w-0 truncate">
                        {t("onboarding.rehaul.setupChoice.cloud.freePlan.dictation")}
                      </span>
                    </li>
                    <li className="flex items-center gap-2">
                      <Video
                        className="size-3.5 shrink-0 text-[var(--onboarding-accent)]"
                        strokeWidth={2}
                      />
                      <span className="min-w-0 truncate">
                        {t("onboarding.rehaul.setupChoice.cloud.freePlan.meetings")}
                      </span>
                    </li>
                  </ul>
                </div>
              </div>
            </div>
            <CardAction
              brand
              caption={t("onboarding.rehaul.setupChoice.cloud.noCardRequired")}
              onClick={chooseCloud}
            >
              {isSignedIn
                ? t("onboarding.rehaul.setupChoice.cloud.continue")
                : t("onboarding.rehaul.setupChoice.cloud.signIn")}
            </CardAction>
          </SetupCard>
        )}

        {localAllowed && (
          <SetupCard>
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <span className="flex -space-x-2" aria-hidden="true">
                  {getLocalASROrganizations(registryVersion).map(({ id }) => {
                    if (id === "openwhispr") {
                      return (
                        <span
                          key={id}
                          className={cn(
                            BRAND_BADGE_CLASS,
                            "ring-[1.33px] ring-[var(--onboarding-surface)]"
                          )}
                        >
                          <BrandMark className="size-6" />
                        </span>
                      );
                    }
                    const icon = getProviderIcon(id);
                    return (
                      <span
                        key={id}
                        className="flex size-9 items-center justify-center overflow-hidden rounded-full bg-[var(--onboarding-inverse-surface)] ring-[1.33px] ring-[var(--onboarding-surface)]"
                      >
                        {icon ? (
                          <img
                            src={icon}
                            alt=""
                            decoding="async"
                            draggable={false}
                            className={cn(
                              id === "nvidia" ? "size-full object-cover" : "size-4",
                              isMonochromeProvider(id) && "invert dark:invert-0"
                            )}
                          />
                        ) : (
                          <Brain className="size-4 text-[var(--onboarding-surface)]" />
                        )}
                      </span>
                    );
                  })}
                </span>
                <span className="rounded-[47px] bg-[var(--onboarding-surface-tertiary)] px-[9px] py-1 text-[10px] font-medium leading-[1.4] text-[var(--onboarding-text-primary)]">
                  {t("onboarding.rehaul.setupChoice.local.badge")}
                </span>
              </div>

              <div className="flex flex-col gap-1">
                <h2 className="onboarding-card-title truncate text-[var(--onboarding-text-primary)]">
                  {t("onboarding.rehaul.setupChoice.local.title")}
                </h2>
                <p className="truncate text-[13px] leading-[1.4] text-[var(--onboarding-text-secondary)]">
                  {t("onboarding.rehaul.setupChoice.local.description")}
                </p>
              </div>

              <div className="flex flex-col gap-2.5">
                <ul className="flex flex-col gap-1.5">
                  <PointRow kind="pro">
                    {t("onboarding.rehaul.setupChoice.local.features.free")}
                  </PointRow>
                  <PointRow kind="pro">
                    {t("onboarding.rehaul.setupChoice.local.features.flagshipModels")}
                  </PointRow>
                  <PointRow kind="pro">
                    {t("onboarding.rehaul.setupChoice.local.features.device")}
                  </PointRow>
                  <PointRow kind="pro">
                    {t("onboarding.rehaul.setupChoice.local.features.offline")}
                  </PointRow>
                </ul>

                <div className="border-t border-[var(--onboarding-control-border)] pt-2.5">
                  <ul className="flex flex-col gap-1.5">
                    <PointRow kind="tradeoff">
                      {t(
                        agentAllowed
                          ? "onboarding.rehaul.setupChoice.local.tradeoffs.assistant"
                          : "onboarding.rehaul.setupChoice.local.tradeoffs.screenAware"
                      )}
                    </PointRow>
                    <PointRow kind="tradeoff" tabular>
                      {localAccuracyTradeoff}
                    </PointRow>
                    <PointRow kind="tradeoff" tabular>
                      {t("onboarding.rehaul.setupChoice.local.tradeoffs.space", {
                        minimumSpace: localSpaceGb,
                      })}
                    </PointRow>
                    <PointRow kind="tradeoff">
                      {t("onboarding.rehaul.setupChoice.local.tradeoffs.battery")}
                    </PointRow>
                  </ul>
                </div>
              </div>
            </div>
            <CardAction onClick={() => onSelect("local")}>
              {t("onboarding.rehaul.setupChoice.local.download")}
            </CardAction>
          </SetupCard>
        )}
      </div>

      {moreOptionsAllowed && (
        <button
          type="button"
          onClick={() => setShowMore(true)}
          className={cn(
            "onboarding-pressable rounded-[38px] border border-[var(--onboarding-control-border)] px-4 py-1.5 text-xs font-medium leading-[1.4] text-[var(--onboarding-text-secondary)] hover:bg-[var(--onboarding-surface-hover)] hover:text-[var(--onboarding-text-primary)]",
            FOCUS_RING_CLASS
          )}
        >
          {t("onboarding.rehaul.setupChoice.showMore")}
        </button>
      )}

      <Dialog open={showMore} onOpenChange={(open) => !open && setShowMore(false)}>
        <DialogContent
          overlayClassName="bg-[var(--onboarding-scrim)]! backdrop-blur-[11px]"
          className="w-full max-w-sm gap-6 rounded-3xl border-0 bg-[var(--onboarding-surface)] px-4 pb-6 pt-5 text-start [&>button]:hidden"
        >
          <div
            className="flex h-[190px] items-center justify-center rounded-2xl bg-cover bg-center"
            style={{ backgroundImage: `url(${apiSetupHero})` }}
          >
            <span className="inline-flex items-center gap-1.5 rounded-[38px] border border-[var(--onboarding-control-border)] bg-[var(--onboarding-surface)] px-4 py-2 text-sm font-medium leading-[1.4] text-[var(--onboarding-text-primary)]">
              <KeyRound
                className="size-5 shrink-0 text-[var(--onboarding-accent)]"
                strokeWidth={1.667}
              />
              sk*********Jkn
            </span>
          </div>

          <div className="flex flex-col gap-4">
            <div className="flex flex-col items-center gap-2 text-center">
              <DialogTitle className="text-xl! font-medium! leading-[1.4]! tracking-normal! text-[var(--onboarding-text-primary)]">
                {t("onboarding.rehaul.setupChoice.moreOptions.title")}
              </DialogTitle>
              <DialogDescription className="w-full max-w-xs text-sm leading-[1.4] text-[var(--onboarding-text-secondary)]">
                {t("onboarding.rehaul.setupChoice.moreOptions.description")}
              </DialogDescription>
            </div>

            <div className="rounded-2xl bg-[var(--onboarding-surface-secondary)] px-3.5 py-4">
              {moreSetupOptions.map((row, index) => (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => {
                    setShowMore(false);
                    onSelect("byok", { selfHosted: row.id === "self-hosted" });
                  }}
                  className={cn(
                    "onboarding-pressable flex w-full items-center gap-[14px] text-start",
                    FOCUS_RING_CLASS,
                    index === 0 ? "pb-4" : "border-t border-[var(--onboarding-control-border)] pt-4"
                  )}
                >
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-full border-[1.47px] border-[var(--onboarding-control-border)] text-[var(--onboarding-accent)]">
                    <row.icon className="size-[18px]" strokeWidth={1.667} />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
                    <span className="text-sm font-medium leading-[1.4] text-[var(--onboarding-text-primary)]">
                      {row.title}
                    </span>
                    <span className="text-sm leading-[1.4] text-[var(--onboarding-text-secondary)]">
                      {row.description}
                    </span>
                  </span>
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--onboarding-surface-tertiary)] text-[var(--onboarding-text-tertiary)]">
                    <ChevronRight className="size-4 rtl:rotate-180" strokeWidth={1.667} />
                  </span>
                </button>
              ))}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
