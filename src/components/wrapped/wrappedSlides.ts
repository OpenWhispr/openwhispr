export type WrappedSlideId =
  "cover" | "topWord" | "peakHour" | "aura" | "meetingTopic" | "twin" | "plotTwist" | "summary";

export interface WrappedPalette {
  bg: string;
  accent: string;
  secondary: string;
  text: string;
  muted: string;
  pillBg: string;
  pillText: string;
  darkText: boolean;
}

export interface WrappedSlideConfig {
  id: WrappedSlideId;
  isCover?: boolean;
  palette: WrappedPalette;
}

export const WRAPPED_BANNER_DISMISSED_KEY = "wrapped2026BannerDismissed";
export const WRAPPED_SHARE_FILENAME = "openwhispr-wrapped-2026.png";

export const FAKE_WORD_KEYS = [
  "wrapped.guesses.sourdough",
  "wrapped.guesses.circleBack",
  "wrapped.guesses.synergy",
  "wrapped.guesses.literally",
  "wrapped.guesses.perMyLastEmail",
  "wrapped.guesses.touchBase",
] as const;

export const FAKE_TWIN_KEYS = [
  "wrapped.twins.everyone",
  "wrapped.twins.someoneOnMute",
  "wrapped.twins.strangerInTokyo",
  "wrapped.twins.yourNeighbor",
  "wrapped.twins.anotherGhost",
] as const;

/** Campaign window: Dec 1, 2026 through Jan 31, 2027 (local calendar). */
export function isWrapped2026Active(now: Date = new Date()): boolean {
  const year = now.getFullYear();
  const month = now.getMonth();
  return (year === 2026 && month === 11) || (year === 2027 && month === 0);
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

const PEAK_HOURS = [0, 6, 12, 18] as const;

export function formatPeakHourTicks(locale: string): string[] {
  try {
    const formatter = new Intl.DateTimeFormat(locale || "en", { hour: "numeric" });
    return PEAK_HOURS.map((hour) => formatter.format(new Date(2026, 0, 1, hour, 0, 0)));
  } catch {
    return ["12 AM", "6 AM", "12 PM", "6 PM"];
  }
}

const ODOMETER_VALUES: ReadonlyArray<{
  value: number;
  unit: "gigabyte" | "megabyte" | "kilobyte";
}> = [
  { value: 9.4, unit: "gigabyte" },
  { value: 2.1, unit: "gigabyte" },
  { value: 418, unit: "megabyte" },
  { value: 64, unit: "megabyte" },
  { value: 890, unit: "kilobyte" },
  { value: 14, unit: "kilobyte" },
];

export function formatOdometerSteps(locale: string): string[] {
  return ODOMETER_VALUES.map(({ value, unit }) => {
    try {
      return new Intl.NumberFormat(locale || "en", {
        style: "unit",
        unit,
        unitDisplay: "short",
        maximumFractionDigits: 1,
      }).format(value);
    } catch {
      const suffix = unit === "gigabyte" ? "GB" : unit === "megabyte" ? "MB" : "KB";
      return `${value} ${suffix}`;
    }
  });
}

export const WRAPPED_SLIDES: readonly WrappedSlideConfig[] = [
  {
    id: "cover",
    isCover: true,
    palette: {
      bg: "#121318",
      accent: "#D8FF4E",
      secondary: "#2056DF",
      text: "#FFFFFF",
      muted: "rgba(255, 255, 255, 0.78)",
      pillBg: "rgba(216, 255, 78, 0.16)",
      pillText: "#D8FF4E",
      darkText: false,
    },
  },
  {
    id: "topWord",
    palette: {
      bg: "#2056DF",
      accent: "#D8FF4E",
      secondary: "#FF4D8D",
      text: "#FFFFFF",
      muted: "rgba(255, 255, 255, 0.88)",
      pillBg: "rgba(0, 0, 0, 0.24)",
      pillText: "#D8FF4E",
      darkText: false,
    },
  },
  {
    id: "peakHour",
    palette: {
      bg: "#6C50E9",
      accent: "#FFC83D",
      secondary: "#2056DF",
      text: "#FFFFFF",
      muted: "rgba(255, 255, 255, 0.88)",
      pillBg: "rgba(17, 17, 21, 0.34)",
      pillText: "#FFC83D",
      darkText: false,
    },
  },
  {
    id: "aura",
    palette: {
      bg: "#0E0F14",
      accent: "#FF5E7E",
      secondary: "#58A7FE",
      text: "#FFFFFF",
      muted: "rgba(255, 255, 255, 0.82)",
      pillBg: "rgba(255, 94, 126, 0.18)",
      pillText: "#FF9EB2",
      darkText: false,
    },
  },
  {
    id: "meetingTopic",
    palette: {
      bg: "#C8233A",
      accent: "#FFF4B8",
      secondary: "#141418",
      text: "#FFFFFF",
      muted: "rgba(255, 255, 255, 0.94)",
      pillBg: "rgba(20, 20, 24, 0.34)",
      pillText: "#FFF4B8",
      darkText: false,
    },
  },
  {
    id: "twin",
    palette: {
      bg: "#38F2D6",
      accent: "#111115",
      secondary: "#2056DF",
      text: "#111115",
      muted: "rgba(17, 17, 21, 0.82)",
      pillBg: "rgba(17, 17, 21, 0.12)",
      pillText: "#111115",
      darkText: true,
    },
  },
  {
    id: "plotTwist",
    palette: {
      bg: "#0B0C10",
      accent: "#3BF5A4",
      secondary: "#2056DF",
      text: "#FFFFFF",
      muted: "rgba(255, 255, 255, 0.82)",
      pillBg: "rgba(59, 245, 164, 0.15)",
      pillText: "#3BF5A4",
      darkText: false,
    },
  },
  {
    id: "summary",
    isCover: true,
    palette: {
      bg: "#121520",
      accent: "#D8FF4E",
      secondary: "#2056DF",
      text: "#FFFFFF",
      muted: "rgba(255, 255, 255, 0.82)",
      pillBg: "rgba(216, 255, 78, 0.16)",
      pillText: "#D8FF4E",
      darkText: false,
    },
  },
];

export interface WrappedShareCardCopy {
  badge: string;
  headlineLine1: string;
  headlineLine2: string;
  stats: Array<{
    label: string;
    value: string;
    sub: string;
    mint?: boolean;
  }>;
  footerLeft: string;
  footerRight: string;
}

export interface WrappedShareCardOptions {
  locale?: string;
  dir?: "ltr" | "rtl";
}

const DISPLAY_FONT_STACK =
  '"Yowza", "Noto Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const MONO_FONT_STACK = 'ui-monospace, SFMono-Regular, Menlo, "Noto Sans", monospace';

function fillRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawFittedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  weight: number,
  baseSize: number,
  minSize: number,
  family: string
) {
  let size = baseSize;
  ctx.font = `${weight} ${size}px ${family}`;
  while (size > minSize && ctx.measureText(text).width > maxWidth) {
    size -= 2;
    ctx.font = `${weight} ${size}px ${family}`;
  }
  ctx.fillText(text, x, y, maxWidth);
}

export function createWrappedShareCardPng(
  copy: WrappedShareCardCopy,
  options: WrappedShareCardOptions = {}
): string {
  const width = 1200;
  const height = 675;
  const locale = options.locale || "en";
  const dir =
    options.dir ??
    (typeof document !== "undefined" && document.documentElement.dir === "rtl" ? "rtl" : "ltr");
  const isRtl = dir === "rtl";

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is unavailable");

  ctx.direction = dir;

  // Background gradient
  const bg = ctx.createLinearGradient(0, 0, width, height);
  bg.addColorStop(0, "#111218");
  bg.addColorStop(0.52, "#1B2142");
  bg.addColorStop(1, "#2056DF");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // Subtle halftone dots
  ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
  for (let x = 24; x < width; x += 28) {
    for (let y = 24; y < height; y += 28) {
      ctx.beginPath();
      ctx.arc(x, y, 1.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Lime glow accent behind brand tile
  const glowX = isRtl ? 140 : 1060;
  const glow = ctx.createRadialGradient(glowX, 80, 20, glowX, 80, 320);
  glow.addColorStop(0, "rgba(216, 255, 78, 0.28)");
  glow.addColorStop(1, "rgba(216, 255, 78, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(isRtl ? 0 : 680, 0, 520, 420);

  // OpenWhispr brand tile (top-end)
  const tileSize = 72;
  const tileX = isRtl ? 64 : width - 64 - tileSize;
  const tileY = 54;
  const tileGrad = ctx.createLinearGradient(tileX, tileY, tileX, tileY + tileSize);
  tileGrad.addColorStop(0, "#5588F0");
  tileGrad.addColorStop(1, "#2056DF");
  ctx.fillStyle = tileGrad;
  fillRoundedRect(ctx, tileX, tileY, tileSize, tileSize, 18);
  ctx.fill();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.35)";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  const cx = tileX + 36;
  const cy = tileY + 36;
  ctx.strokeStyle = "#FFFFFF";
  ctx.lineWidth = 3.8;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.arc(cx, cy, 20, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx, cy - 8.5);
  ctx.lineTo(cx, cy + 8.5);
  ctx.moveTo(cx - 7.5, cy - 3.8);
  ctx.lineTo(cx - 7.5, cy + 3.8);
  ctx.moveTo(cx + 7.5, cy - 3.8);
  ctx.lineTo(cx + 7.5, cy + 3.8);
  ctx.stroke();

  // Badge pill (constrained so it never touches the brand tile)
  const badgeLabel = copy.badge.toLocaleUpperCase(locale);
  const badgeText = isRtl ? `${badgeLabel}  ●` : `●  ${badgeLabel}`;
  const maxBadgeWidth = width - 64 * 2 - tileSize - 28;
  ctx.font = `700 18px ${DISPLAY_FONT_STACK}`;
  const badgeWidth = Math.min(maxBadgeWidth, ctx.measureText(badgeText).width + 36);
  const badgeX = isRtl ? width - 64 - badgeWidth : 64;
  ctx.fillStyle = "rgba(255, 255, 255, 0.12)";
  fillRoundedRect(ctx, badgeX, 54, badgeWidth, 38, 19);
  ctx.fill();
  ctx.fillStyle = "#D8FF4E";
  ctx.textAlign = isRtl ? "right" : "left";
  ctx.fillText(badgeText, isRtl ? badgeX + badgeWidth - 18 : badgeX + 18, 79, badgeWidth - 36);

  // Headline (kept clear of the brand tile on line 1 and canvas margins on both lines)
  const headlineAnchorX = isRtl ? width - 64 : 64;
  const line1MaxWidth = width - 64 * 2 - tileSize - 28;
  const line2MaxWidth = width - 64 * 2;
  ctx.fillStyle = "#FFFFFF";
  drawFittedText(
    ctx,
    copy.headlineLine1,
    headlineAnchorX,
    162,
    line1MaxWidth,
    700,
    54,
    34,
    DISPLAY_FONT_STACK
  );
  drawFittedText(
    ctx,
    copy.headlineLine2,
    headlineAnchorX,
    224,
    line2MaxWidth,
    700,
    54,
    34,
    DISPLAY_FONT_STACK
  );

  // 2x2 Stats Grid
  const cardW = 524;
  const cardH = 142;
  const gap = 24;
  const startY = 266;
  const innerMaxW = cardW - 52;

  copy.stats.slice(0, 4).forEach((stat, index) => {
    const col = index % 2;
    const visualCol = isRtl ? 1 - col : col;
    const row = Math.floor(index / 2);
    const x = 64 + visualCol * (cardW + gap);
    const y = startY + row * (cardH + gap);

    ctx.save();
    fillRoundedRect(ctx, x, y, cardW, cardH, 20);
    ctx.fillStyle = "rgba(0, 0, 0, 0.34)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.clip();

    const textX = isRtl ? x + cardW - 26 : x + 26;
    ctx.textAlign = isRtl ? "right" : "left";

    ctx.fillStyle = "rgba(255, 255, 255, 0.68)";
    drawFittedText(ctx, stat.label, textX, y + 40, innerMaxW, 600, 18, 13, DISPLAY_FONT_STACK);

    ctx.fillStyle = stat.mint ? "#3BF5A4" : "#D8FF4E";
    drawFittedText(ctx, stat.value, textX, y + 84, innerMaxW, 700, 32, 20, MONO_FONT_STACK);

    ctx.fillStyle = "rgba(255, 255, 255, 0.6)";
    drawFittedText(ctx, stat.sub, textX, y + 116, innerMaxW, 500, 17, 13, DISPLAY_FONT_STACK);

    ctx.restore();
  });

  // Clean brand footer
  ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(64, 608);
  ctx.lineTo(width - 64, 608);
  ctx.stroke();

  const footerStartX = isRtl ? width - 64 : 64;
  const footerEndX = isRtl ? 64 : width - 64;

  ctx.fillStyle = "rgba(255, 255, 255, 0.9)";
  ctx.textAlign = isRtl ? "right" : "left";
  drawFittedText(ctx, copy.footerLeft, footerStartX, 642, 620, 600, 19, 14, DISPLAY_FONT_STACK);

  ctx.fillStyle = "rgba(255, 255, 255, 0.72)";
  ctx.textAlign = isRtl ? "left" : "right";
  drawFittedText(ctx, copy.footerRight, footerEndX, 642, 400, 600, 18, 13, MONO_FONT_STACK);

  return canvas.toDataURL("image/png");
}
