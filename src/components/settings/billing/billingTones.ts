/** success marks money saved, such as a yearly discount. */
export type BillingTone = "neutral" | "info" | "success" | "warning" | "destructive";

const BADGE_TONES: Record<BillingTone, string> = {
  neutral: "bg-surface-tertiary text-secondary",
  info: "bg-brand-solid/10 text-brand-solid",
  success: "bg-green-solid/10 text-green-solid",
  warning: "bg-amber-solid/10 text-amber-solid",
  destructive: "bg-red-solid/10 text-red-solid",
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
  info: "text-brand-solid",
  success: "text-green-solid",
  warning: "text-amber-solid",
  destructive: "text-red-solid",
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
