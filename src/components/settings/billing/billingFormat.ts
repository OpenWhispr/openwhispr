import type { TFunction } from "i18next";
import { formatAmount } from "../../../utils/formatAmount";

const PLANS = "settingsPage.billing.plans";
const PRICING = "settingsPage.account.pricing";

/** A plan's price line: Pro per month, Business per seat, yearly as the monthly equivalent. */
export function planPriceLine(t: TFunction, plan: "pro" | "business", yearly: boolean): string {
  if (plan === "pro") {
    return yearly
      ? t(`${PLANS}.pricePerMonthYearly`, { price: t(`${PRICING}.pro.annualEquivalent`) })
      : t(`${PLANS}.pricePerMonth`, { price: t(`${PRICING}.pro.monthlyPrice`) });
  }
  return yearly
    ? t(`${PLANS}.pricePerSeatYearly`, { price: t(`${PRICING}.business.annualEquivalent`) })
    : t(`${PLANS}.pricePerSeat`, { price: t(`${PRICING}.business.monthlyPrice`) });
}

/** A billing date in the reader's locale; a string that isn't a date is shown as it came. */
export function formatBillingDate(iso: string, language: string | undefined): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(language, { month: "short", day: "numeric", year: "numeric" });
}

export interface BillingInvoiceValue {
  date?: string | null;
  amount?: number | null;
  currency?: string | null;
}

export function formatBillingInvoice(
  { date, amount, currency }: BillingInvoiceValue,
  language: string | undefined
): string {
  const dateLabel = date ? formatBillingDate(date, language) : "";
  const amountLabel =
    typeof amount === "number" && Number.isFinite(amount) && currency?.trim()
      ? formatAmount(amount, currency)
      : "";
  return [dateLabel, amountLabel].filter(Boolean).join(" · ");
}

/**
 * Model params are strings: ISO dates reach t() in the reader's locale, and a day count or a
 * count reaches it as a number `count`, which picks the key's plural form.
 */
export function translationParams(
  params: Record<string, string> | undefined,
  formatDate: (iso: string) => string
): Record<string, string | number> | undefined {
  if (!params) return undefined;
  const result: Record<string, string | number> = { ...params };
  if (params.date) result.date = formatDate(params.date);
  if (params.days !== undefined) result.count = Number(params.days);
  if (params.count !== undefined) result.count = Number(params.count);
  return result;
}
