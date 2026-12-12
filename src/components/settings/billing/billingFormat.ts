import type { TFunction } from "i18next";
import type { ProviderStore } from "../../../lib/usageStore";
import { formatAmount } from "../../../utils/formatAmount";

const PLANS = "settingsPage.billing.plans";
const PRICING = "settingsPage.account.pricing";

export function storeManageLabelKey(store: ProviderStore): string {
  return store === "play_store"
    ? "settingsPage.account.billing.manageInGooglePlay"
    : "settingsPage.account.billing.manageInAppStore";
}

/**
 * The list prices in cents, as checkout charges them for one person or one member; the pricing
 * strings show the same.
 */
export const PLAN_PRICE_CENTS = {
  pro: { monthly: 800, annual: 8000 },
  business: { monthly: 1600, annual: 16000 },
} as const;

/**
 * A plan's price line, yearly as the monthly equivalent. Pro is per month, Business and
 * Enterprise per seat, or all per member where a workspace buys one plan for everyone
 * (`perMember`). Enterprise's is the list price; sales sets the contract.
 */
export function planPriceLine(
  t: TFunction,
  plan: "pro" | "business" | "enterprise",
  yearly: boolean,
  perMember = false
): string {
  const price = t(`${PRICING}.${plan}.${yearly ? "annualEquivalent" : "monthlyPrice"}`);
  const unit = perMember ? "Member" : plan === "pro" ? "Month" : "Seat";
  return t(`${PLANS}.pricePer${unit}${yearly ? "Yearly" : ""}`, { price });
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
