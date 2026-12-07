// Annotate (experimental, #3634) settings shared by the Settings page, the
// store and the overlay. Main keeps a CommonJS twin of the mode list and the
// retention snap (src/helpers/annotateDeliveryPlan.js, annotateStorage.js);
// test/utils/annotateSettings.test.js pins the two together.

export const ANNOTATE_DELIVERY_MODES = ["auto", "save-file", "clipboard"] as const;

export type AnnotateDeliveryMode = (typeof ANNOTATE_DELIVERY_MODES)[number];

export const DEFAULT_ANNOTATE_DELIVERY_MODE: AnnotateDeliveryMode = "auto";

/** Unknown or hand-edited values fall back to "auto", the issue's default. */
export function normalizeAnnotateDeliveryMode(value: unknown): AnnotateDeliveryMode {
  return typeof value === "string" && (ANNOTATE_DELIVERY_MODES as readonly string[]).includes(value)
    ? (value as AnnotateDeliveryMode)
    : DEFAULT_ANNOTATE_DELIVERY_MODE;
}

export const ANNOTATE_DELIVERY_OPTIONS = [
  { value: "auto", messageKey: "settingsPage.general.annotateHotkey.delivery.auto" },
  { value: "save-file", messageKey: "settingsPage.general.annotateHotkey.delivery.saveFile" },
  { value: "clipboard", messageKey: "settingsPage.general.annotateHotkey.delivery.clipboard" },
] as const satisfies readonly { value: AnnotateDeliveryMode; messageKey: string }[];

/** Days a saved annotation is kept; 0 keeps files forever. */
export const ANNOTATE_RETENTION_CHOICES = [0, 1, 7, 30, 90] as const;

export const DEFAULT_ANNOTATE_RETENTION_DAYS = 7;

/**
 * Snaps a stored value to an offered retention period. Anything else (a
 * hand-edited localStorage entry, an empty string) becomes the 7-day default,
 * so a bad value can neither delete files early nor keep them forever.
 */
export function snapAnnotateRetentionDays(value: unknown): number {
  const isNumeric = typeof value === "number" || (typeof value === "string" && value.trim() !== "");
  const days = isNumeric ? Number(value) : NaN;
  return (ANNOTATE_RETENTION_CHOICES as readonly number[]).includes(days)
    ? days
    : DEFAULT_ANNOTATE_RETENTION_DAYS;
}

export const ANNOTATE_RETENTION_OPTIONS = [
  { days: 0, messageKey: "settingsPage.general.annotateHotkey.retention.keep" },
  { days: 1, messageKey: "settingsPage.general.annotateHotkey.retention.day1" },
  { days: 7, messageKey: "settingsPage.general.annotateHotkey.retention.days7" },
  { days: 30, messageKey: "settingsPage.general.annotateHotkey.retention.days30" },
  { days: 90, messageKey: "settingsPage.general.annotateHotkey.retention.days90" },
] as const;

/** Long edge of the flattened PNG; larger screenshots are scaled down, never up. */
export const ANNOTATE_MAX_OUTPUT_EDGE_PX = 2560;
