import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import type { PersonalUsageRow } from "../../../lib/personalPlanState";
import { BillingBlock, BillingBox, UsageMeterRow, UsageValueRow } from "./BillingUi";

const P = "settingsPage.billing.personal";

/** The Usage block: cloud dictation words and cloud meeting hours, or nothing to show. */
export function CloudUsageBlock({
  rows,
  formatDate,
}: {
  rows: PersonalUsageRow[];
  formatDate: (iso: string) => string;
}): ReactElement | null {
  const { t, i18n } = useTranslation();
  const formatNumber = (value: number): string => value.toLocaleString(i18n?.language);

  const usageRow = (row: PersonalUsageRow, index: number): ReactElement | null => {
    if (row.kind === "unlimited" || row.kind === "meetingUnlimited") {
      const unlimitedLabel = t(
        row.kind === "unlimited" ? `${P}.usage.cloudDictation` : `${P}.usage.cloudMeetings`
      );
      return <UsageValueRow key={index} label={unlimitedLabel} value={t(`${P}.usage.unlimited`)} />;
    }
    if (row.kind === "meetingHours") {
      const hours = (seconds: number) => formatNumber(Math.round(seconds / 360) / 10);
      const date = formatDate(row.resetAt);
      const meetingCaption =
        row.tone === "destructive"
          ? t(`${P}.usage.meetingHoursReached`, { date })
          : row.tone === "warning"
            ? t(`${P}.usage.meetingHoursAlmost`)
            : t(`${P}.usage.meetingHoursMonthly`, { date });
      return (
        <UsageMeterRow
          key={index}
          label={t(`${P}.usage.cloudMeetings`)}
          value={t(`${P}.usage.meetingHoursValue`, {
            used: hours(row.usedSeconds),
            limit: hours(row.limitSeconds),
          })}
          percent={(row.usedSeconds / row.limitSeconds) * 100}
          caption={meetingCaption}
          tone={row.tone}
        />
      );
    }
    // Older APIs report no limit; a meter against 0 would mean nothing.
    if (row.limit <= 0) return null;
    const caption =
      row.tone === "destructive"
        ? t(`${P}.usage.limitReached`)
        : row.tone === "warning"
          ? t(`${P}.usage.wordsLeft`, { remaining: formatNumber(row.remaining) })
          : t(`${P}.usage.rolling`);
    return (
      <UsageMeterRow
        key={index}
        label={t(`${P}.usage.cloudDictation`)}
        value={t(`${P}.usage.wordsValue`, {
          used: formatNumber(row.used),
          limit: formatNumber(row.limit),
        })}
        percent={(row.used / row.limit) * 100}
        caption={caption}
        tone={row.tone}
      />
    );
  };

  const usageRows = rows.map(usageRow).filter((row) => row !== null);
  if (usageRows.length === 0) return null;
  return (
    <BillingBlock title={t(`${P}.blocks.usage`)}>
      <BillingBox>{usageRows}</BillingBox>
    </BillingBlock>
  );
}
