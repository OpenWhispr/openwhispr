export type BillingTone = "neutral" | "info" | "warning" | "destructive";

const BADGE_TONES: Record<BillingTone, string> = {
  neutral: "bg-surface-tertiary text-secondary",
  info: "bg-brand-solid/10 text-brand-solid",
  warning: "bg-amber-solid/10 text-amber-solid",
  destructive: "bg-red-solid/10 text-red-solid",
};

const BANNER_TONES: Record<BillingTone, string> = {
  neutral: "bg-surface-tertiary",
  info: "bg-brand-solid/10",
  warning: "bg-amber-solid/10",
  destructive: "bg-red-solid/10",
};

const TITLE_TONES: Record<BillingTone, string> = {
  neutral: "text-primary",
  info: "text-brand-solid",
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
