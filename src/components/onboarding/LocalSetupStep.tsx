// "We recommend these settings": the local setup card. It shows what the app
// read about this computer, the three picks (dictation, cleanup, assistant) with
// what each does, and one button that downloads them in turn. Proceed
// opens once dictation is on disk; cleanup and the assistant can finish in the
// background. The page title and subtitle belong to OnboardingFlow.
// Settings are only written by onProceed.
import { useMemo, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/button";
import { ProviderIcon } from "../ui/ProviderIcon";
import { Check } from "../icons";
import { AnimatedEllipsis } from "./AnimatedEllipsis";
import { localSetupComputerName, localSetupLanguageLabel } from "./localSetupLabels";
import {
  enabledDownloads,
  fitLocalSetupToSpace,
  isAppleChipMac,
  rowSizeLabel,
  type LocalSetupDownload,
  type LocalSetupLine,
  type LocalSetupPlan,
  type LocalSetupRow,
  type LocalSetupRowId,
  type LocalSetupSwitches,
} from "../../config/localSetup";
import type { ComputerProfile } from "../../types/electron";
import { isQueued, localSetupItemKey } from "./localSetupDownloadState";
import {
  useLocalSetupDownloads,
  type LocalSetupHandOff,
  type LocalSetupRowProgress,
} from "./useLocalSetupDownloads";
import { useLocalSetupSpace } from "./useLocalSetupSpace";

type Translate = (key: string, options?: Record<string, unknown>) => string;
type Fit = ReturnType<typeof fitLocalSetupToSpace>;

const DASH = "–";

const CARD_CLASS =
  "mt-4 mx-auto w-full max-w-[30rem] rounded-[1.125rem] border border-[var(--onboarding-control-border)] bg-[var(--onboarding-surface)] px-4 py-3.5 text-[var(--onboarding-text-primary)]";
const PANEL_CLASS =
  "rounded-2xl border border-[var(--onboarding-control-border)] bg-[var(--onboarding-surface-secondary)]";
const TILE_CLASS =
  "relative flex size-11 shrink-0 items-center justify-center rounded-xl border border-[var(--onboarding-control-border)] bg-[var(--onboarding-surface)]";
const BADGE_CLASS =
  "rounded-[47px] bg-[var(--onboarding-surface-tertiary)] px-[9px] py-1 text-[10px] leading-[1.4] text-[var(--onboarding-text-primary)]";
// The button while it can't be pressed: flat grey instead of the brand glass.
const BUTTON_GREY_CLASS =
  "bg-none bg-[var(--onboarding-surface-secondary)] text-[var(--onboarding-text-tertiary)] shadow-none border border-[var(--onboarding-control-border)] disabled:opacity-100";

const ROW_KIND_KEYS: Record<LocalSetupRowId, string> = {
  dictation: "onboarding.rehaul.localSetup.rows.dictation",
  cleanup: "onboarding.rehaul.localSetup.rows.cleanup",
  assistant: "onboarding.rehaul.localSetup.rows.assistant",
};
// A row too slow for this computer reads as memory too (Josh, 2026-11-03): its line
// says the model exceeds what the computer can carry, with no figures to quote.
const UNAVAILABLE_HEADING_KEYS: Record<NonNullable<LocalSetupRow["reason"]>, string> = {
  tooSlow: "onboarding.rehaul.localSetup.unavailable.notEnoughMemory",
  memory: "onboarding.rehaul.localSetup.unavailable.notEnoughMemory",
  memoryUnread: "onboarding.rehaul.localSetup.unavailable.memoryUnread",
  organization: "onboarding.rehaul.localSetup.unavailable.organization",
  catalog: "transcription.parakeet.unavailable",
};
const DESCRIPTION_KEYS: Record<LocalSetupRowId, string> = {
  dictation: "onboarding.rehaul.localSetup.description.dictation",
  cleanup: "onboarding.rehaul.localSetup.description.cleanup",
  assistant: "onboarding.rehaul.localSetup.description.assistant",
};

const formatGb = (bytes: number): string => (bytes / 1e9).toFixed(1);

function lineText(
  line: LocalSetupLine,
  onMac: boolean,
  t: Translate,
  i18nLanguage: string
): string {
  switch (line.key) {
    case "languageNotLocal":
      return t("onboarding.rehaul.localSetup.line.languageNotLocal", {
        languages: localSetupLanguageLabel(line.languages, i18nLanguage),
      });
    case "requiredByOrganization":
      return t("onboarding.rehaul.localSetup.line.requiredByOrganization");
    case "organizationModelsUnrunnable":
      return t("onboarding.rehaul.localSetup.line.organizationModelsUnrunnable");
    case "notEnoughMemory": {
      const values = { model: line.model, needed: line.neededGb, have: line.haveGb };
      return onMac
        ? t("onboarding.rehaul.localSetup.unavailable.memoryMac", values)
        : t("onboarding.rehaul.localSetup.unavailable.memoryComputer", values);
    }
    case "memoryUnread":
      return t("onboarding.rehaul.localSetup.unavailable.memoryUnreadLine", {
        model: line.model,
        needed: line.neededGb,
      });
  }
}

function PlatformBrandLogo({ platform }: { platform: ComputerProfile["platform"] }): ReactElement {
  if (platform === "darwin") {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 25 32"
        fill="currentColor"
        className="h-5 w-4 text-[#73737a] dark:text-[#d4d4d8]"
      >
        <path d="M17.175 4.867c1.205-1.29 2.02-3.081 1.797-4.867-1.736.062-3.84 1.019-5.086 2.309-1.117 1.142-2.095 2.967-1.834 4.718 1.937.131 3.916-.872 5.123-2.16zm3.697 12.334c-.037-4.004 3.17-5.927 3.312-6.02-1.803-2.719-4.611-3.091-5.611-3.133-2.391-.251-4.662 1.448-5.876 1.448-1.209 0-3.079-1.415-5.062-1.377-2.607.043-5.009 1.561-6.348 3.967-2.708 4.84-.694 12.01 1.945 15.936 1.29 1.922 2.826 4.078 4.843 4 1.947-.078 2.681-1.295 5.03-1.295 2.35 0 3.008 1.295 5.064 1.256 2.092-.039 3.416-1.959 4.695-3.887 1.48-2.229 2.09-4.387 2.125-4.496-.045-.026-4.074-1.611-4.117-6.399z" />
      </svg>
    );
  }
  if (platform === "win32") {
    return (
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-5">
        <path d="M11.4 11.4H2V2h9.4v9.4z" fill="#F25022" />
        <path d="M22 11.4h-9.4V2H22v9.4z" fill="#7FBA00" />
        <path d="M11.4 22H2v-9.4h9.4V22z" fill="#00A4EF" />
        <path d="M22 22h-9.4v-9.4H22V22z" fill="#FFB900" />
      </svg>
    );
  }
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="currentColor"
      className="size-5 text-[var(--onboarding-text-primary)]"
    >
      <path d="M12.504 0c-.155 0-.315.008-.48.021-4.226.333-3.105 4.807-3.17 6.298-.076 1.092-.3 1.953-1.05 3.02-.885 1.051-2.127 2.75-2.716 4.521-.278.832-.41 1.684-.287 2.489a.424.424 0 00-.11.135c-.26.268-.45.6-.663.839-.199.199-.485.267-.797.4-.313.136-.658.269-.864.68-.09.189-.136.394-.132.602 0 .199.027.4.055.536.058.399.116.728.04.97-.249.68-.28 1.145-.106 1.484.174.334.535.47.94.601.81.2 1.91.135 2.774.6.926.466 1.866.67 2.616.47.526-.116.97-.464 1.208-.946.587-.003 1.23-.269 2.26-.334.699-.058 1.574.267 2.577.2.025.134.063.198.114.333l.003.003c.391.778 1.113 1.132 1.884 1.071.771-.06 1.592-.536 2.257-1.306.631-.765 1.683-1.084 2.378-1.503.348-.199.629-.469.649-.853.023-.4-.2-.811-.714-1.376v-.097l-.003-.003c-.17-.2-.25-.535-.338-.926-.085-.401-.182-.786-.492-1.046h-.003c-.059-.054-.123-.067-.188-.135a.357.357 0 00-.19-.064c.431-1.278.264-2.55-.173-3.694-.533-1.41-1.465-2.638-2.175-3.483-.796-1.005-1.576-1.957-1.56-3.368.026-2.152.236-6.133-3.544-6.139zm.529 3.405h.013c.213 0 .396.062.584.198.19.135.33.332.438.533.105.259.158.459.166.724 0-.02.006-.04.006-.06v.105a.086.086 0 01-.004-.021l-.004-.024a1.807 1.807 0 01-.15.706.953.953 0 01-.213.335.71.71 0 00-.088-.042c-.104-.045-.198-.064-.284-.133a1.312 1.312 0 00-.22-.066c.05-.06.146-.133.183-.198.053-.128.082-.264.088-.402v-.02a1.21 1.21 0 00-.061-.4c-.045-.134-.101-.2-.183-.333-.084-.066-.167-.132-.267-.132h-.016c-.093 0-.176.03-.262.132a.8.8 0 00-.205.334 1.18 1.18 0 00-.09.4v.019c.002.089.008.179.02.267-.193-.067-.438-.135-.607-.202a1.635 1.635 0 01-.018-.2v-.02a1.772 1.772 0 01.15-.768c.082-.22.232-.406.43-.533a.985.985 0 01.594-.2zm-2.962.059h.036c.142 0 .27.048.399.135.146.129.264.288.344.465.09.199.14.4.153.667v.004c.007.134.006.2-.002.266v.08c-.03.007-.056.018-.083.024-.152.055-.274.135-.393.2.012-.09.013-.18.003-.267v-.015c-.012-.133-.04-.2-.082-.333a.613.613 0 00-.166-.267.248.248 0 00-.183-.064h-.021c-.071.006-.13.04-.186.132a.552.552 0 00-.12.27.944.944 0 00-.023.33v.015c.012.135.037.2.08.334.046.134.098.2.166.268.01.009.02.018.034.024-.07.057-.117.07-.176.136a.304.304 0 01-.131.068 2.62 2.62 0 01-.275-.402 1.772 1.772 0 01-.155-.667 1.759 1.759 0 01.08-.668 1.43 1.43 0 01.283-.535c.128-.133.26-.2.418-.2zm1.37 1.706c.332 0 .733.065 1.216.399.293.2.523.269 1.052.468h.003c.255.136.405.266.478.399v-.131a.571.571 0 01.016.47c-.123.31-.516.643-1.063.842v.002c-.268.135-.501.333-.775.465-.276.135-.588.292-1.012.267a1.139 1.139 0 01-.448-.067 3.566 3.566 0 01-.322-.198c-.195-.135-.363-.332-.612-.465v-.005h-.005c-.4-.246-.616-.512-.686-.71-.07-.268-.005-.47.193-.6.224-.135.38-.271.483-.336.104-.074.143-.102.176-.131h.002v-.003c.169-.202.436-.47.839-.601.139-.036.294-.065.466-.065zm2.8 2.142c.358 1.417 1.196 3.475 1.735 4.473.286.534.855 1.659 1.102 3.024.156-.005.33.018.513.064.646-1.671-.546-3.467-1.089-3.966-.22-.2-.232-.335-.123-.335.59.534 1.365 1.572 1.646 2.757.13.535.16 1.104.021 1.67.067.028.135.06.205.067 1.032.534 1.413.938 1.23 1.537v-.002c-.06-.135-.12-.2-.18-.264-.12-.135-.18-.27-.42-.401-.24-.135-.42-.2-.42-.2-.166-.066-.39-.135-.59-.135a.927.927 0 00-.27.035c-.12-.17-.18-.27-.24-.402a.544.544 0 00-.12-.2.09.09 0 00-.06 0c.03.06.06.135.09.202.05.135.09.2.06.27a1.08 1.08 0 01-.12-.27c-.09-.2-.21-.465-.27-.535h-.003c-.06-.066-.12-.2-.18-.27-.03-.066-.12-.2-.12-.265 0-.015.03-.03.06 0 .03.07.09.135.12.202.06.066.12.2.18.265.06.066.12.135.24.27.12.135.12.135.18.27.03.066.06.135.09.135.06-.066.18-.135.39-.2.21-.05.45-.05.54 0-.12-.39-.66-.87-.96-.99-.3-.135-.6-.2-.87-.135h-.003c-.03-.135-.03-.27 0-.402.03-.135.09-.27.21-.402.21-.2.39-.334.6-.4.21-.066.45-.066.69 0 .03-.135-.03-.27-.15-.402-.21-.135-.51-.2-.81-.2-.3 0-.54.066-.75.135h-.003c-.06-.066-.12-.135-.18-.2a1.98 1.98 0 00-.3-.27c-.24-.135-.53-.333-.66-.465a3.48 3.48 0 01-.42-.666l-.003-.003c-.09-.135-.18-.27-.3-.334-.06-.066-.18-.135-.24-.2-.21-.135-.24-.334-.24-.535.06-.2.18-.27.24-.27.18.03.3.2.42.402.12.2.24.465.33.733-.09-.466-.33-.867-.69-1.135h-.003c-.36-.265-.66-.4-.84-.665a1.98 1.98 0 01-.21-.465c.06.066.12.135.21.2.09.066.18.2.27.27.09.066.18.135.27.27.03.033.06.07.09.1zm1.35.6c-.03.066.09.135.24.2.18.066.39.2.45.27-.06-.066-.18-.066-.3-.135a.86.86 0 01-.24-.2c-.03-.066-.06-.066-.12-.066-.03 0-.03-.066-.03-.066zm-2.88-.334c-.39-.2-.63-.066-.75.066-.12.135-.18.4-.18.534.03-.066.09-.2.15-.27.06-.066.12-.135.24-.2.12-.066.24-.066.39 0 .09.034.15.066.21.135-.03-.066-.03-.135-.06-.2zm-.27.867c-.03 0-.06.066-.06.135 0 .066.03.135.09.135.03 0 .03-.066.03-.135s-.03-.135-.06-.135z" />
    </svg>
  );
}

function ComputerCard({ profile }: { profile: ComputerProfile }): ReactElement {
  const { t } = useTranslation();
  const appleChip = isAppleChipMac(profile);
  const cells: Array<[string, string]> = [
    [
      appleChip
        ? t("onboarding.rehaul.localSetup.computer.chip")
        : t("onboarding.rehaul.localSetup.computer.processor"),
      profile.processorName || DASH,
    ],
    [
      t("onboarding.rehaul.localSetup.computer.memory"),
      profile.memoryGb > 0
        ? t("onboarding.rehaul.localSetup.computer.memoryValue", { gb: profile.memoryGb })
        : DASH,
    ],
    [
      t("onboarding.rehaul.localSetup.computer.graphics"),
      appleChip
        ? t("onboarding.rehaul.localSetup.computer.builtIn")
        : (profile.graphicsName ?? profile.nvidia?.name ?? DASH),
    ],
  ];

  return (
    <div className={`${PANEL_CLASS} px-2 pb-2 pt-2.5`}>
      <div className="flex items-center gap-3">
        <span className={TILE_CLASS}>
          <PlatformBrandLogo platform={profile.platform} />
        </span>
        <span className="min-w-0 flex-1 truncate text-base font-medium text-[var(--onboarding-text-primary)]">
          {localSetupComputerName(profile, t)}
        </span>
      </div>
      <div className="mt-2.5 grid grid-cols-3 border-t border-[var(--onboarding-control-border)]">
        {cells.map(([label, value], index) => (
          <div
            key={label}
            className={`min-w-0 px-2 pb-1 pt-2.5 ${
              index > 0 ? "border-s border-[var(--onboarding-control-border)] ps-3" : ""
            }`}
          >
            <span className="block text-xs text-[var(--onboarding-text-tertiary)]">{label}</span>
            <span className="mt-0.5 block text-sm font-medium leading-[1.3] text-[var(--onboarding-text-primary)]">
              {value}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Download progress drawn over the row's icon; no wedge while the row waits its turn. */
function DownloadPie({ percent, label }: { percent: number | null; label: string }): ReactElement {
  const center = 13;
  const radius = 7.5;
  let wedge = null;
  if (percent != null && percent >= 99.9) {
    wedge = <circle cx={center} cy={center} r={radius} fill="var(--onboarding-accent)" />;
  } else if (percent != null && percent > 0) {
    const angle = (2 * Math.PI * percent) / 100;
    const x = (center + radius * Math.sin(angle)).toFixed(2);
    const y = (center - radius * Math.cos(angle)).toFixed(2);
    const large = percent > 50 ? 1 : 0;
    wedge = (
      <path
        d={`M${center} ${center} L${center} ${center - radius} A${radius} ${radius} 0 ${large} 1 ${x} ${y} Z`}
        fill="var(--onboarding-accent)"
      />
    );
  }
  return (
    <svg
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent ?? undefined}
      className="absolute inset-0 m-auto"
      width="26"
      height="26"
      viewBox="0 0 26 26"
    >
      <circle
        cx={center}
        cy={center}
        r="10"
        fill="rgba(0,0,0,.45)"
        stroke="var(--onboarding-accent)"
        strokeWidth="1.6"
      />
      {wedge}
    </svg>
  );
}

function SetupSwitch({
  checked,
  disabled,
  label,
  onToggle,
}: {
  checked: boolean;
  disabled: boolean;
  label: string;
  onToggle: () => void;
}): ReactElement {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
      className={`relative h-[1.375rem] w-9 shrink-0 cursor-pointer rounded-full transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--onboarding-accent)_30%,transparent)] disabled:cursor-default disabled:opacity-60 ${
        checked ? "bg-[var(--onboarding-accent)]" : "bg-[var(--onboarding-surface-tertiary)]"
      }`}
    >
      <span
        className={`absolute top-[3px] size-4 rounded-full bg-white transition-[inset-inline-start] duration-200 ${
          checked ? "start-[calc(100%-1rem-3px)]" : "start-[3px]"
        }`}
      />
    </button>
  );
}

function SetupRow({
  row,
  on,
  description,
  size,
  progress,
  started,
  switchable,
  cloudAllowed,
  onToggle,
  onRetry,
}: {
  row: LocalSetupRow;
  on: boolean;
  description: string | null;
  size: string;
  progress: LocalSetupRowProgress;
  started: boolean;
  switchable: boolean;
  cloudAllowed: boolean;
  onToggle: () => void;
  onRetry: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const unavailable = row.label === "unavailable";
  const active = on && !unavailable;
  const kind = t(ROW_KIND_KEYS[row.id]);
  const showPie = started && active && isQueued(progress.status);
  const done = active && progress.status === "done";
  const failed = active && progress.status === "failed";
  const dim = !unavailable && !on;

  const badge = failed ? (
    <button
      type="button"
      onClick={onRetry}
      aria-label={t("onboarding.rehaul.localSetup.retryRow", { row: kind })}
      className="ms-1.5 shrink-0 cursor-pointer rounded-full px-1.5 text-xs font-medium text-[var(--onboarding-accent)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--onboarding-accent)_30%,transparent)]"
    >
      {t("onboarding.rehaul.localSetup.retry")}
    </button>
  ) : unavailable ? (
    // The organization's allow-list rules this row out, not the computer, so Cloud isn't the advice.
    cloudAllowed &&
    row.reason !== "organization" && (
      <span className={`ms-1.5 shrink-0 ${BADGE_CLASS}`}>
        {t("onboarding.rehaul.localSetup.badge.cloud")}
      </span>
    )
  ) : switchable ? (
    <span className={`ms-1.5 shrink-0 ${BADGE_CLASS}`}>
      {t("onboarding.rehaul.localSetup.badge.optional")}
    </span>
  ) : null;

  return (
    <div
      data-local-setup-row={row.id}
      className="flex h-24 items-center gap-3 border-b border-[var(--onboarding-control-border)] px-2 last:border-b-0"
    >
      <span className={`${TILE_CLASS} ${dim ? "opacity-55" : ""}`}>
        {unavailable ? (
          <span className="text-[1.1rem] text-[var(--onboarding-text-tertiary)]">{DASH}</span>
        ) : (
          <ProviderIcon
            provider={row.providerIcon}
            className={`size-5 ${showPie ? "opacity-30" : ""}`}
          />
        )}
        {showPie && (
          <DownloadPie
            percent={progress.status === "waiting" ? null : progress.percent}
            label={kind}
          />
        )}
        {done && (
          <span
            role="img"
            aria-label={t("onboarding.rehaul.localSetup.downloaded")}
            className="absolute -bottom-[5px] -end-[5px] flex size-[18px] items-center justify-center rounded-full border-2 border-[var(--onboarding-surface-secondary)] bg-[var(--onboarding-success)] text-[var(--onboarding-success-foreground)]"
          >
            <Check className="size-3" aria-hidden="true" />
          </span>
        )}
      </span>

      <div className={`min-w-0 flex-1 ${dim ? "opacity-55" : ""}`}>
        <span className="block text-xs leading-4 text-[var(--onboarding-text-tertiary)]">
          {kind}
        </span>
        <span className="mt-0.5 flex min-w-0 items-center whitespace-nowrap text-base font-medium leading-6 text-[var(--onboarding-text-primary)]">
          {/* Only the name gives way to a long translation; size and badge stay whole. */}
          <span className="min-w-0 truncate">
            {unavailable ? t(UNAVAILABLE_HEADING_KEYS[row.reason ?? "tooSlow"]) : row.modelName}
          </span>
          {!unavailable && (
            <span className="ms-1 shrink-0 text-sm font-normal tabular-nums text-[var(--onboarding-text-secondary)]">
              · {size}
            </span>
          )}
          {badge}
        </span>
        {/* Two lines, so a reason like "…needs 16 GB of memory, this Mac has 8 GB"
            reads in full; the row height is fixed for two. The title catches a
            translation longer than that. */}
        <span
          className="mt-0.5 line-clamp-2 text-sm leading-5 text-[var(--onboarding-text-secondary)]"
          title={description ?? undefined}
        >
          {description}
        </span>
      </div>

      {/* Fixed width, so a row reads the same with or without its switch. Dictation
          can't be switched off and has none, which leaves its name more room. */}
      {switchable && (
        <span className="flex w-12 shrink-0 justify-end">
          {!unavailable && (
            <SetupSwitch
              checked={on && !failed}
              disabled={started}
              label={kind}
              onToggle={onToggle}
            />
          )}
        </span>
      )}
    </div>
  );
}

export function LocalSetupStep({
  plan,
  onProceed,
  onUseCloud,
}: {
  plan: LocalSetupPlan;
  /** handOff is taken once onboarding can finish, so a failed finish leaves the downloads here. */
  onProceed: (handOff: () => LocalSetupHandOff) => void;
  onUseCloud?: () => void;
}): ReactElement {
  const { t, i18n } = useTranslation();
  const { space, settled: spaceSettled } = useLocalSetupSpace();
  // Switches the user set. Empty until the first flip, so the space fit may turn
  // rows off; after a flip it holds both, so the fit never overrides the user.
  const [requested, setRequested] = useState<Partial<LocalSetupSwitches>>({});
  // Rows the fit had turned off when the user took over, for their "off to fit" line.
  const [keptOffToFit, setKeptOffToFit] = useState<LocalSetupRowId[]>([]);
  // The fit at the moment Download was pressed: later space reads don't move it.
  const [frozenFit, setFrozenFit] = useState<Fit | null>(null);
  const [startedDictation, setStartedDictation] = useState<LocalSetupRow | null>(null);
  // What the inventory found on disk. It arrives through the downloads hook, which
  // itself needs the fitted switches, so it is copied here (see below the hook).
  const [onDisk, setOnDisk] = useState<string[]>([]);
  const [inventoryLoaded, setInventoryLoaded] = useState(false);

  const liveFit = useMemo<Fit>(() => {
    // Models already downloaded (say, before Back) need no free space, so the fit
    // waits for the inventory too: a returning user never sees a row trimmed for a
    // frame because what is on disk wasn't known yet.
    const isOnDisk = (item: LocalSetupDownload): boolean =>
      onDisk.includes(localSetupItemKey(item));
    if (space && inventoryLoaded) return fitLocalSetupToSpace(plan, requested, space, isOnDisk);
    // Not read yet: everything fits until the reads say otherwise.
    return {
      switches: { ...plan.startingSwitches, ...requested },
      autoOff: [],
      state: "fits",
      requiredBytes: 0,
    };
  }, [plan, requested, space, onDisk, inventoryLoaded]);
  const fit = frozenFit ?? liveFit;
  const { switches } = fit;

  const downloads = useLocalSetupDownloads(plan, switches);
  // Adjusting state during render: React re-renders straight away with the new
  // inventory, before anything is committed, so the fit never shows stale rows.
  if (downloads.onDisk !== onDisk) setOnDisk(downloads.onDisk);
  if (downloads.inventoryLoaded !== inventoryLoaded) setInventoryLoaded(downloads.inventoryLoaded);
  const queue = useMemo(() => enabledDownloads(plan, switches), [plan, switches]);
  const onMac = plan.profile.platform === "darwin";

  const offToFit = [...fit.autoOff, ...keptOffToFit].filter(
    (id) => id !== "dictation" && !switches[id]
  );
  const dictationStatus = downloads.rows.dictation.status;
  const optionalStatuses = queue
    .filter(({ rowId }) => rowId !== "dictation")
    .map(({ rowId }) => downloads.rows[rowId].status);
  // Download waits for the free-space read and the inventory, or it would freeze a
  // fit that hasn't seen either.
  const readsLanded = spaceSettled && inventoryLoaded;
  const currentDictation = plan.rows.find((row) => row.id === "dictation");
  // Retirement stops new downloads, but a transfer already started can finish and
  // keep working. A different model or an organization block must still stop Proceed.
  const completedRetiredDictation =
    downloads.started &&
    dictationStatus === "done" &&
    currentDictation?.reason === "catalog" &&
    startedDictation &&
    localSetupItemKey(startedDictation.download) === localSetupItemKey(currentDictation.download)
      ? startedDictation
      : null;
  const dictationBlocked = currentDictation?.label === "unavailable" && !completedRetiredDictation;
  const phase:
    "proceed" | "download" | "downloading" | "failed" | "noSpace" | "reading" | "blocked" =
    dictationBlocked
      ? "blocked"
      : downloads.allDone || (downloads.started && dictationStatus === "done")
        ? "proceed"
        : downloads.started
          ? isQueued(dictationStatus)
            ? "downloading"
            : "failed"
          : !readsLanded
            ? "reading"
            : fit.state === "noSpace" || fit.state === "overflow"
              ? "noSpace"
              : "download";

  const toggle = (id: keyof LocalSetupSwitches): void => {
    if (downloads.started) return;
    setKeptOffToFit((kept) => [...new Set([...kept, ...liveFit.autoOff])].filter((r) => r !== id));
    setRequested({ ...liveFit.switches, [id]: !liveFit.switches[id] });
  };

  const press = (): void => {
    if (phase === "proceed") {
      onProceed(downloads.handOff);
    } else if (phase === "download") {
      setFrozenFit(liveFit);
      setStartedDictation(currentDictation ?? null);
      downloads.start();
    }
  };

  let foot = t("onboarding.rehaul.localSetup.foot.default");
  if (phase === "blocked") {
    foot = t("onboarding.rehaul.localSetup.foot.dictationUnavailable");
  } else if (phase === "failed") {
    foot = t("onboarding.rehaul.localSetup.foot.dictationFailed");
  } else if (phase === "proceed" && optionalStatuses.some(isQueued)) {
    foot = t("onboarding.rehaul.localSetup.foot.finishesInBackground");
  } else if (phase === "proceed" && optionalStatuses.includes("failed")) {
    foot = t("onboarding.rehaul.localSetup.foot.failedStaysOff");
  } else if (space && !downloads.started && !downloads.allDone) {
    const values = { needed: formatGb(fit.requiredBytes), free: formatGb(space.availableBytes) };
    if (fit.state === "noSpace") {
      foot = onMac
        ? t("onboarding.rehaul.localSetup.foot.noSpaceMac", values)
        : t("onboarding.rehaul.localSetup.foot.noSpaceComputer", values);
    } else if (fit.state === "overflow" || offToFit.length > 0) {
      foot = onMac
        ? t("onboarding.rehaul.localSetup.foot.needsMac", values)
        : t("onboarding.rehaul.localSetup.foot.needsComputer", values);
    }
  }

  const describe = (row: LocalSetupRow, on: boolean): string | null => {
    const progress = downloads.rows[row.id];
    if (on && row.label !== "unavailable" && progress.status === "failed") {
      return progress.error ?? t("onboarding.rehaul.localSetup.line.failed");
    }
    if (row.label !== "unavailable" && !on && offToFit.includes(row.id)) {
      return t("onboarding.rehaul.localSetup.line.offToFit");
    }
    if (row.line) return lineText(row.line, onMac, t, i18n.language);
    if (row.reason === "catalog") return null;
    if (row.label === "unavailable")
      return t("onboarding.rehaul.localSetup.unavailable.exceedsMemory");
    // A switched-off row still says what it does: the switch shows it's off.
    return t(DESCRIPTION_KEYS[row.id]);
  };

  return (
    <section className={CARD_CLASS}>
      <ComputerCard profile={plan.profile} />

      <div className={`mt-3.5 ${PANEL_CLASS}`}>
        {plan.rows.map((planRow) => {
          const row =
            planRow.id === "dictation" && completedRetiredDictation
              ? completedRetiredDictation
              : planRow;
          const on = row.id === "dictation" || switches[row.id];
          // The graphics pack's size shows on the row it downloads with, unnamed.
          const pack =
            queue
              .find(({ rowId }) => rowId === row.id)
              ?.items.find((item) => item.kind === "llamaVulkan") ?? null;
          return (
            <SetupRow
              key={row.id}
              row={row}
              on={on}
              description={describe(row, on)}
              size={rowSizeLabel(row, pack)}
              progress={downloads.rows[row.id]}
              started={downloads.started}
              switchable={row.id !== "dictation"}
              cloudAllowed={plan.cloudAllowed}
              onToggle={() => row.id !== "dictation" && toggle(row.id)}
              onRetry={() => downloads.retry(row.id)}
            />
          );
        })}
      </div>

      <div className="mt-4 flex flex-col gap-2">
        <Button
          type="button"
          onClick={press}
          disabled={phase !== "proceed" && phase !== "download"}
          className={`h-10 w-full rounded-[38px] px-5 text-sm ${
            phase === "proceed" || phase === "download" ? "" : BUTTON_GREY_CLASS
          }`}
        >
          {phase === "proceed" || phase === "failed" ? (
            t("onboarding.rehaul.localSetup.button.proceed")
          ) : phase === "downloading" ? (
            <span>
              {t("onboarding.rehaul.localSetup.button.downloading")}
              <span className="inline-block w-[1.1em] text-start">
                <AnimatedEllipsis />
              </span>
            </span>
          ) : phase === "noSpace" ? (
            t("onboarding.rehaul.localSetup.button.noSpace")
          ) : (
            t("onboarding.rehaul.localSetup.button.download")
          )}
        </Button>
        {plan.cloudAllowed && onUseCloud && (
          <button
            type="button"
            data-local-setup-use-cloud=""
            onClick={onUseCloud}
            className="onboarding-pressable h-9 w-full rounded-[38px] border border-[var(--onboarding-control-border)] px-5 text-xs font-medium leading-[1.4] text-[var(--onboarding-text-secondary)] hover:bg-[var(--onboarding-surface-hover)] hover:text-[var(--onboarding-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--onboarding-accent)_35%,transparent)]"
          >
            {t("onboarding.rehaul.localSetup.button.useCloud")}
          </button>
        )}
      </div>
      <p
        data-local-setup-foot=""
        aria-live="polite"
        className="mx-1 mt-2.5 text-center text-xs leading-normal text-[var(--onboarding-text-tertiary)]"
      >
        {foot}
      </p>
    </section>
  );
}

/**
 * The card's frame while the plan is still being worked out (the computer or
 * policy read hasn't landed). It has the real card's panels at their heights for
 * three rows, so nothing moves when the card fills in. With a message (the
 * policy couldn't be read), the rows' panel says so instead of staying blank.
 */
export function LocalSetupStepPlaceholder({ message }: { message?: string }): ReactElement {
  return (
    <section aria-busy={message ? undefined : true} className={CARD_CLASS}>
      {/* ComputerCard: the header tile, then one line of label and value. */}
      <div aria-hidden="true" className={`${PANEL_CLASS} px-2 pb-2 pt-3`}>
        <div className="h-11" />
        <div className="mt-3 border-t border-[var(--onboarding-control-border)] px-2 pb-1 pt-2.5">
          <span className="block text-xs">&nbsp;</span>
          <span className="mt-0.5 block text-sm leading-[1.3]">&nbsp;</span>
        </div>
      </div>
      {/* Three h-24 rows, the two borders between them and the panel's own. */}
      <div
        className={`mt-4 ${PANEL_CLASS} flex h-[calc(18rem+4px)] items-center justify-center px-6 text-center text-sm text-[var(--onboarding-text-secondary)]`}
      >
        {message}
      </div>
      <div aria-hidden="true" className="mt-4 h-10" />
      <p aria-hidden="true" className="mx-1 mt-2.5 text-xs leading-normal">
        &nbsp;
      </p>
    </section>
  );
}
