/** success marks money saved, such as a yearly discount. */
export type BillingTone = "neutral" | "info" | "success" | "warning" | "destructive";

const BADGE_TONES: Record<BillingTone, string> = {
  neutral: "bg-surface-tertiary text-secondary",
  info: "bg-brand-solid/10 text-brand",
  success: "bg-green-solid/10 text-green",
  warning: "bg-amber-solid/10 text-amber",
  destructive: "bg-red-solid/10 text-red",
};

const BANNER_TONES: Record<BillingTone, string> = {
  neutral: "bg-surface-tertiary",
  info: "bg-brand-solid/10",
  success: "bg-green-solid/10",
  warning: "bg-amber-solid/10",
  destructive: "bg-red-solid/10",
};

const TITLE_TONES: Record<BillingTone, string> = {
  neutral: "text-primary",
  info: "text-brand",
  success: "text-green",
  warning: "text-amber",
  destructive: "text-red",
};

export function badgeToneClass(tone: BillingTone): string {
  return BADGE_TONES[tone];
}

export function bannerToneClass(tone: BillingTone): string {
  return BANNER_TONES[tone];
}

export function titleToneClass(tone: BillingTone): string {
  return TITLE_TONES[tone];
}
