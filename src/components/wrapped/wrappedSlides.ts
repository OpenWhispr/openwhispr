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
      muted: "rgba(255, 255, 255, 0.86)",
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
      muted: "rgba(255, 255, 255, 0.85)",
      pillBg: "rgba(255, 255, 255, 0.16)",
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
      muted: "rgba(255, 255, 255, 0.8)",
      pillBg: "rgba(255, 94, 126, 0.18)",
      pillText: "#FF9EB2",
      darkText: false,
    },
  },
  {
    id: "meetingTopic",
    palette: {
      bg: "#E93B52",
      accent: "#FFF4B8",
      secondary: "#141418",
      text: "#FFFFFF",
      muted: "rgba(255, 255, 255, 0.88)",
      pillBg: "rgba(20, 20, 24, 0.26)",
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
      muted: "rgba(17, 17, 21, 0.78)",
      pillBg: "rgba(17, 17, 21, 0.11)",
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
      muted: "rgba(255, 255, 255, 0.8)",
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
      muted: "rgba(255, 255, 255, 0.8)",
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

export function createWrappedShareCardPng(copy: WrappedShareCardCopy): string {
  const width = 1200;
  const height = 675;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is unavailable");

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

  // Lime glow accent top-right
  const glow = ctx.createRadialGradient(1060, 80, 20, 1060, 80, 320);
  glow.addColorStop(0, "rgba(216, 255, 78, 0.28)");
  glow.addColorStop(1, "rgba(216, 255, 78, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(680, 0, 520, 420);

  // Badge pill
  const badgeText = `●  ${copy.badge.toUpperCase()}`;
  ctx.font = '700 18px "Yowza", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const badgeWidth = ctx.measureText(badgeText).width + 36;
  ctx.fillStyle = "rgba(255, 255, 255, 0.12)";
  fillRoundedRect(ctx, 64, 54, badgeWidth, 38, 19);
  ctx.fill();
  ctx.fillStyle = "#D8FF4E";
  ctx.fillText(badgeText, 82, 79);

  // OpenWhispr brand tile (top-right)
  const tileX = width - 64 - 72;
  const tileY = 54;
  const tileGrad = ctx.createLinearGradient(tileX, tileY, tileX, tileY + 72);
  tileGrad.addColorStop(0, "#5588F0");
  tileGrad.addColorStop(1, "#2056DF");
  ctx.fillStyle = tileGrad;
  fillRoundedRect(ctx, tileX, tileY, 72, 72, 18);
  ctx.fill();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.35)";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Brand mark inside tile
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

  // Headline
  ctx.fillStyle = "#FFFFFF";
  ctx.font = '900 54px "Yowza", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText(copy.headlineLine1, 64, 162);
  ctx.fillText(copy.headlineLine2, 64, 224);

  // 2x2 Stats Grid
  const cardW = 524;
  const cardH = 142;
  const gap = 24;
  const startY = 266;

  copy.stats.slice(0, 4).forEach((stat, index) => {
    const col = index % 2;
    const row = Math.floor(index / 2);
    const x = 64 + col * (cardW + gap);
    const y = startY + row * (cardH + gap);

    ctx.fillStyle = "rgba(0, 0, 0, 0.34)";
    fillRoundedRect(ctx, x, y, cardW, cardH, 20);
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = "rgba(255, 255, 255, 0.68)";
    ctx.font = '600 18px "Yowza", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText(stat.label, x + 26, y + 40);

    ctx.fillStyle = stat.mint ? "#3BF5A4" : "#D8FF4E";
    ctx.font = "900 32px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(stat.value, x + 26, y + 84);

    ctx.fillStyle = "rgba(255, 255, 255, 0.56)";
    ctx.font = '500 17px "Yowza", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText(stat.sub, x + 26, y + 116);
  });

  // Clean brand footer (no URL)
  ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(64, 608);
  ctx.lineTo(width - 64, 608);
  ctx.stroke();

  ctx.fillStyle = "rgba(255, 255, 255, 0.9)";
  ctx.font = '600 19px "Yowza", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText(copy.footerLeft, 64, 642);

  ctx.fillStyle = "rgba(255, 255, 255, 0.68)";
  ctx.font = "600 18px ui-monospace, SFMono-Regular, Menlo, monospace";
  const rightWidth = ctx.measureText(copy.footerRight).width;
  ctx.fillText(copy.footerRight, width - 64 - rightWidth, 642);

  return canvas.toDataURL("image/png");
}
