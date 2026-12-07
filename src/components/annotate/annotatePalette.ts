// Tools, ink colours and stroke widths for the Annotate overlay. The ink
// colours are drawn into the user's screenshot, so they are fixed values and
// not theme tokens: they must read the same on any screen content.

export const ANNOTATE_TOOLS = ["pen", "rect", "arrow"] as const;

export type AnnotateTool = (typeof ANNOTATE_TOOLS)[number];

export const ANNOTATE_TOOL_OPTIONS = [
  { id: "pen", messageKey: "annotate.tools.pen", shortcut: "P" },
  { id: "rect", messageKey: "annotate.tools.rect", shortcut: "R" },
  { id: "arrow", messageKey: "annotate.tools.arrow", shortcut: "A" },
] as const satisfies readonly { id: AnnotateTool; messageKey: string; shortcut: string }[];

export const ANNOTATE_COLOR_IDS = ["red", "orange", "yellow", "green", "blue", "white"] as const;

export type AnnotateColorId = (typeof ANNOTATE_COLOR_IDS)[number];

// The shortcut is the colour's 1-based position, matching keys 1-6.
export const ANNOTATE_COLORS = [
  { id: "red", hex: "#EF4444", messageKey: "annotate.colors.red", shortcut: "1" },
  { id: "orange", hex: "#F97316", messageKey: "annotate.colors.orange", shortcut: "2" },
  { id: "yellow", hex: "#FACC15", messageKey: "annotate.colors.yellow", shortcut: "3" },
  { id: "green", hex: "#22C55E", messageKey: "annotate.colors.green", shortcut: "4" },
  { id: "blue", hex: "#3B82F6", messageKey: "annotate.colors.blue", shortcut: "5" },
  { id: "white", hex: "#FFFFFF", messageKey: "annotate.colors.white", shortcut: "6" },
] as const satisfies readonly {
  id: AnnotateColorId;
  hex: string;
  messageKey: string;
  shortcut: string;
}[];

export const ANNOTATE_WIDTHS = ["thin", "medium", "thick"] as const;

export type AnnotateWidth = (typeof ANNOTATE_WIDTHS)[number];

/** Stroke width in overlay (CSS) pixels; flattening scales it to image pixels. */
export const WIDTH_PX: Readonly<Record<AnnotateWidth, number>> = {
  thin: 3,
  medium: 6,
  thick: 10,
};

export const ANNOTATE_WIDTH_OPTIONS = [
  { id: "thin", messageKey: "annotate.width.thin" },
  { id: "medium", messageKey: "annotate.width.medium" },
  { id: "thick", messageKey: "annotate.width.thick" },
] as const satisfies readonly { id: AnnotateWidth; messageKey: string }[];

export const DEFAULT_ANNOTATE_TOOL: AnnotateTool = "pen";
export const DEFAULT_ANNOTATE_COLOR: AnnotateColorId = "red";
export const DEFAULT_ANNOTATE_WIDTH: AnnotateWidth = "medium";

export function annotateColorHex(color: AnnotateColorId): string {
  const match = ANNOTATE_COLORS.find((entry) => entry.id === color);
  return (match ?? ANNOTATE_COLORS[0]).hex;
}

export function annotateWidthPx(width: AnnotateWidth): number {
  return WIDTH_PX[width] ?? WIDTH_PX[DEFAULT_ANNOTATE_WIDTH];
}

/** The W shortcut: thin → medium → thick → thin. */
export function nextAnnotateWidth(width: AnnotateWidth): AnnotateWidth {
  const index = ANNOTATE_WIDTHS.indexOf(width);
  return ANNOTATE_WIDTHS[(index + 1) % ANNOTATE_WIDTHS.length];
}
