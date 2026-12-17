import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BarChart3, Clock3, Flame, Gauge, Mic2 } from "./icons";
import { useTranslation } from "react-i18next";
import { useHotkey } from "../hooks/useHotkey";
import { useSettingsStore } from "../stores/settingsStore";
import { subscribeToAnalyticsRefresh } from "../services/AnalyticsService";
import {
  buildAnalyticsActivityDays,
  estimateMinutesSaved,
  TYPING_WORDS_PER_MINUTE,
} from "../helpers/analytics";
import type { AnalyticsDailyBucket, AnalyticsSummary } from "../types/electron";
import { cn } from "./lib/utils";
import { Button } from "./ui/button";
import DictationHotkeyHint from "./ui/DictationHotkeyHint";
import EmptyStateCard from "./ui/EmptyStateCard";
import { PAGE_CONTENT_WIDTH_CLASS } from "./ui/pageWidth";
import { Skeleton } from "./ui/skeleton";
import { Tooltip } from "./ui/tooltip";

type ActivityDay = { date: string; words: number };

const ACTIVITY_INTENSITY_CLASSES = [
  "bg-text-primary/6",
  "bg-brand-solid/25",
  "bg-brand-solid/45",
  "bg-brand-solid/70",
  "bg-brand-solid",
] as const;

function dateFromLocalKey(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, month - 1, day, 12);
}

function Heatmap({ daily }: { daily: AnalyticsDailyBucket[] | null }) {
  const { t, i18n } = useTranslation();
  const calendar = useMemo(() => {
    const days: ActivityDay[] = buildAnalyticsActivityDays(daily ?? []);
    const cells: Array<ActivityDay | null> = [
      ...Array(dateFromLocalKey(days[0].date).getDay()).fill(null),
      ...days,
    ];
    while (cells.length % 7 !== 0) cells.push(null);

    const weeks = Array.from({ length: cells.length / 7 }, (_, index) =>
      cells.slice(index * 7, index * 7 + 7)
    );
    const monthFormatter = new Intl.DateTimeFormat(i18n.language, { month: "short" });
    let previousMonth = "";
    const monthLabels = weeks.map((week, index) => {
      const labelDay =
        week.find((day) => day?.date.endsWith("-01")) ||
        (index === 0 ? week.find((day) => day !== null) : null);
      if (!labelDay) return null;
      const month = labelDay.date.slice(0, 7);
      if (month === previousMonth) return null;
      previousMonth = month;
      return monthFormatter.format(dateFromLocalKey(labelDay.date));
    });

    return {
      maxWords: Math.max(1, ...days.map((day) => day.words)),
      monthLabels,
      todayDate: days[days.length - 1].date,
      weeks,
    };
  }, [daily, i18n.language]);

  const weekdayLabels = useMemo(
    () =>
      Array.from({ length: 7 }, (_, index) =>
        new Intl.DateTimeFormat(i18n.language, { weekday: "short" }).format(
          new Date(2024, 0, 7 + index, 12)
        )
      ),
    [i18n.language]
  );
  // Fixed tracks, sized to the 1.5rem cells they hold. minmax(0, 1fr) let every
  // week column collapse toward zero while the cells stayed 24px wide, so the
  // squares overflowed their tracks and overlapped each other; the grid also
  // contributed no intrinsic width, leaving overflow-x nothing to scroll, so
  // the newest weeks — today's cell among them — were painted outside the
  // scrollable area on any window narrower than about 1050px.
  const columnStyle = { gridTemplateColumns: `repeat(${calendar.weeks.length}, 1.5rem)` };

  return (
    // Focusable, so the chart can be scrolled without a mouse. role="img" used
    // to sit on the container, which made every descendant presentational and
    // silently discarded the per-day labels below it; the cells carry it now
    // and the group only names the chart.
    <div
      className="overflow-x-auto rounded-sm pb-1 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand-solid/40"
      tabIndex={0}
      role="group"
      aria-label={t("insights.activityLabel")}
    >
      <div className="w-max">
        <div className="grid grid-cols-[auto_max-content] gap-x-3">
          <div aria-hidden="true" />
          <div className="grid h-4 gap-2" style={columnStyle} aria-hidden="true">
            {calendar.monthLabels.map((label, index) => (
              <span key={index} className="truncate text-[10px] font-medium text-secondary/70">
                {label}
              </span>
            ))}
          </div>

          <div className="grid grid-rows-7 gap-0.5" aria-hidden="true">
            {weekdayLabels.map((label) => (
              <span key={label} className="flex items-center text-[10px] text-secondary/70">
                {label}
              </span>
            ))}
          </div>

          {/* Until the summary arrives every day reads as empty, so the cells pulse and
              stay inert: no "0 words" tooltip or label for a day that isn't counted yet. */}
          <div
            className={cn("grid gap-2", !daily && "animate-pulse")}
            style={columnStyle}
            inert={!daily}
          >
            {calendar.weeks.map((week, weekIndex) => (
              <div key={weekIndex} className="grid grid-rows-7 gap-0.5">
                {week.map((day, dayIndex) => {
                  if (!day) {
                    return (
                      <div
                        key={dayIndex}
                        aria-hidden="true"
                        className="size-6 justify-self-center"
                      />
                    );
                  }
                  const intensity =
                    day.words === 0
                      ? 0
                      : Math.max(1, Math.ceil((day.words / calendar.maxWords) * 4));
                  const tooltip = t("insights.dayTooltip", {
                    date: day.date,
                    count: day.words,
                  });
                  return (
                    <div key={day.date} className="justify-self-center">
                      <Tooltip content={tooltip}>
                        <div
                          role="img"
                          aria-label={tooltip}
                          className={cn(
                            "size-6 rounded-sm",
                            ACTIVITY_INTENSITY_CLASSES[intensity],
                            day.date === calendar.todayDate &&
                              "ring-1 ring-brand-solid ring-offset-1 ring-offset-surface-primary"
                          )}
                        />
                      </Tooltip>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>

        <div className="mt-2 flex items-center text-[10px] text-secondary">
          <div className="flex items-center gap-2">
            <span>{t("insights.activityLess")}</span>
            <div className="flex items-center gap-1" aria-hidden="true">
              {ACTIVITY_INTENSITY_CLASSES.slice(1).map((className) => (
                <span key={className} className={cn("size-3 rounded-sm", className)} />
              ))}
            </div>
            <span>{t("insights.activityMore")}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

// Under an hour in minutes, under ten as hours and minutes, then whole hours.
function formatDuration(minutes: number, language: string): string {
  const unit = (name: "hour" | "minute", value: number) =>
    new Intl.NumberFormat(language, {
      style: "unit",
      unit: name,
      unitDisplay: "narrow",
      maximumFractionDigits: 0,
    }).format(value);
  const total = Math.round(minutes);
  if (total < 60) return unit("minute", total);
  if (total >= 600 || total % 60 === 0) return unit("hour", Math.round(total / 60));
  return new Intl.ListFormat(language, { type: "unit", style: "narrow" }).format([
    unit("hour", Math.floor(total / 60)),
    unit("minute", total % 60),
  ]);
}

function MetricCard({
  icon: Icon,
  label,
  value,
  detail,
  largeValue = false,
  className,
}: {
  icon: typeof BarChart3;
  label: string;
  // Null until the summary loads; the line holds a skeleton meanwhile.
  value: string | null;
  detail: string | null;
  largeValue?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("rounded-xl border border-default/70 bg-surface-primary/70 p-4", className)}>
      <div className="flex items-center gap-2 text-secondary">
        <Icon size={14} />
        <span className="text-xs">{label}</span>
      </div>
      <p
        className={cn(
          "mt-3 font-semibold tracking-tight text-primary",
          largeValue ? "text-3xl" : "text-2xl"
        )}
      >
        {value ?? (
          <Skeleton className={cn("inline-block w-20 align-middle", largeValue ? "h-7" : "h-6")} />
        )}
      </p>
      <p className="mt-1 text-[11px] text-secondary/70">
        {detail ?? <Skeleton className="inline-block h-2.5 w-24 align-middle" />}
      </p>
    </div>
  );
}

// The dashboard a user gets once they've dictated: the metric cards over the activity
// heatmap. Null while the summary loads; every value holds a skeleton meanwhile.
function UsageDashboard({ summary }: { summary: AnalyticsSummary | null }) {
  const { t, i18n } = useTranslation();
  // i18n.language, not the runtime default: the OS locale is not the language
  // the app is being read in, so a Japanese UI rendered 12.3K where 1.2万
  // belongs, next to correctly localized month labels in the same card.
  const number = useMemo(
    () => new Intl.NumberFormat(i18n.language, { notation: "compact", maximumFractionDigits: 1 }),
    [i18n.language]
  );

  const minutesSaved = summary && estimateMinutesSaved(summary.totalWords, summary.averageWpm);

  return (
    <>
      {!summary && (
        <p role="status" className="sr-only">
          {t("controlPanel.loading")}
        </p>
      )}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
        <MetricCard
          icon={Mic2}
          label={t("insights.wordsSpoken")}
          value={summary && number.format(summary.totalWords)}
          detail={t("insights.allTime")}
          largeValue
          className="lg:col-span-3"
        />
        <MetricCard
          icon={Clock3}
          label={t("insights.timeSaved")}
          value={
            summary && (minutesSaved == null ? "—" : formatDuration(minutesSaved, i18n.language))
          }
          detail={t("insights.timeSavedDetail", { wpm: TYPING_WORDS_PER_MINUTE })}
          largeValue
          className="lg:col-span-3"
        />
        <MetricCard
          icon={Gauge}
          label={t("insights.wordsPerMinute")}
          value={summary && (summary.averageWpm == null ? "—" : number.format(summary.averageWpm))}
          detail={summary && t("insights.wpmCoverage", { count: summary.wpmCoveragePercent })}
          className="lg:col-span-2"
        />
        <MetricCard
          icon={BarChart3}
          label={t("insights.dictations")}
          value={summary && number.format(summary.totalDictations)}
          detail={t("insights.allTime")}
          className="lg:col-span-2"
        />
        <MetricCard
          icon={Flame}
          label={t("insights.currentStreak")}
          value={summary && t("insights.days", { count: summary.currentStreakDays })}
          detail={summary && t("insights.longestStreak", { count: summary.longestStreakDays })}
          className="col-span-2"
        />
      </div>

      <div className="mt-5 rounded-2xl border border-default/70 bg-surface-primary/70 px-5 py-2.5">
        <h2 className="text-base font-medium text-primary">{t("insights.activity")}</h2>
        <div className="mt-2">
          <Heatmap daily={summary?.daily ?? null} />
        </div>
      </div>
    </>
  );
}

// 0 ≤ n < 1, stable per index, so the preview's heatmap is the same on every visit.
function unitHash(index: number) {
  let x = Math.imul(index ^ (index >>> 16), 0x45d9f3b);
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  return ((x ^ (x >>> 16)) >>> 0) / 2 ** 32;
}

// Sample usage for the locked preview: a few months of dictation that is busier on
// weekdays and picks up over time, so the heatmap reads like a real one.
function buildPreviewSummary(): AnalyticsSummary {
  const days = buildAnalyticsActivityDays([]);
  const daily = days.map(({ date }, index) => {
    const progress = index / (days.length - 1);
    const weekday = dateFromLocalKey(date).getDay();
    const chance = weekday === 0 || weekday === 6 ? 0.15 : 0.3 + progress * 0.55;
    const words =
      unitHash(index) < chance
        ? Math.round((0.3 + unitHash(index + days.length) * 0.7) * (400 + progress * 1600))
        : 0;
    return { date, words, dictations: 0, spokenDurationMs: 0 };
  });
  return {
    totalWords: daily.reduce((sum, day) => sum + day.words, 0),
    totalDictations: 1260,
    totalSpokenDurationMs: 0,
    averageWpm: 142,
    currentStreakDays: 12,
    longestStreakDays: 21,
    wpmCoveragePercent: 96,
    daily,
  };
}

// Before the first dictation: the dashboard as it will look, filled with sample
// usage and locked behind a card that says how to start.
function UsagePreview() {
  const { t } = useTranslation();
  const { hotkey } = useHotkey();
  const summary = useMemo(buildPreviewSummary, []);

  return (
    <div className="relative">
      <div
        aria-hidden="true"
        inert
        className="pointer-events-none select-none opacity-50 blur-[1px] [mask-image:linear-gradient(to_bottom,#000_45%,transparent)]"
      >
        <UsageDashboard summary={summary} />
      </div>
      <div className="absolute inset-0 flex items-center justify-center p-6">
        <EmptyStateCard
          icon={BarChart3}
          title={t("insights.emptyTitle")}
          description={t("insights.emptyBody")}
          headingLevel={2}
          className="w-full max-w-sm bg-surface-primary/95 shadow-xl dark:bg-surface-secondary/95"
        >
          <DictationHotkeyHint hotkey={hotkey} className="text-[13px]" />
        </EmptyStateCard>
      </div>
    </div>
  );
}

function YourUsage({ dataRetentionEnabled }: { dataRetentionEnabled: boolean }) {
  const { t } = useTranslation();
  const [summary, setSummary] = useState<AnalyticsSummary | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  // Every dictation broadcasts analytics-changed, so loads overlap; only the
  // newest one may write state, or a slow reply overwrites a fresher summary.
  const requestIdRef = useRef(0);
  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    let local: AnalyticsSummary;
    try {
      local = await window.electronAPI.getAnalyticsSummary();
    } catch (error) {
      if (requestId !== requestIdRef.current) return;
      console.error("Reading local Insights failed:", error);
      setLoadFailed(true);

      return;
    }
    if (requestId !== requestIdRef.current) return;
    setLoadFailed(false);
    setSummary(local);
  }, []);
  useEffect(() => {
    const dispose = subscribeToAnalyticsRefresh(load);
    return () => {
      requestIdRef.current++;
      dispose();
    };
  }, [load]);

  if (loadFailed) {
    return (
      <div className="rounded-lg border border-default bg-surface-primary/50 backdrop-blur-sm dark:bg-surface-primary/60">
        <div className="flex flex-col items-center justify-center gap-3 px-4 py-16 text-center">
          <p className="max-w-sm text-sm text-secondary">{t("insights.loadError")}</p>
          <button
            type="button"
            onClick={() => void load()}
            className="rounded-md border border-default px-3 py-1.5 text-xs font-medium text-primary hover:bg-state-hover"
          >
            {t("common.retry")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      {!dataRetentionEnabled && (
        <div className="mb-5 rounded-lg border border-amber bg-amber-surface px-3.5 py-2.5 flex items-center gap-2.5">
          <span className="text-amber shrink-0 text-sm">⊘</span>
          <p className="text-xs text-amber leading-relaxed">
            {t("insights.dataRetentionDisabled")}
          </p>
        </div>
      )}

      {summary?.totalDictations === 0 ? <UsagePreview /> : <UsageDashboard summary={summary} />}
    </>
  );
}

export default function InsightsView() {
  const { t } = useTranslation();
  const dataRetentionEnabled = useSettingsStore((s) => s.dataRetentionEnabled);

  return (
    <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "flex min-h-full flex-col px-6 py-6")}>
      <div className="mt-6 flex flex-1 flex-col">
        <YourUsage dataRetentionEnabled={dataRetentionEnabled} />
        <p className="mt-auto pt-8 text-center text-[11px] text-secondary/70">
          {t("insights.onDevicePrivacy")}
        </p>
      </div>
    </div>
  );
}
