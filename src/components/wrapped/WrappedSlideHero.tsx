import {
  type CSSProperties,
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import logo from "../../assets/logo.svg";
import { Check, Copy, Download, Loader2, Lock } from "../icons";
import { cn } from "../lib/utils";
import {
  FAKE_TWIN_KEYS,
  FAKE_WORD_KEYS,
  formatPeakHourTicks,
  prefersReducedMotion,
  type WrappedPalette,
  type WrappedShareCardCopy,
  type WrappedSlideConfig,
} from "./wrappedSlides";

const PEAK_BAR_CHOREOGRAPHY = [
  { a: 4, b: 2, c: 7 },
  { a: 7, b: 4, c: 9 },
  { a: 10, b: 6, c: 5 },
  { a: 5, b: 9, c: 8 },
  { a: 8, b: 5, c: 11 },
  { a: 11, b: 7, c: 6 },
  { a: 6, b: 10, c: 9 },
  { a: 9, b: 5, c: 7 },
  { a: 11, b: 8, c: 10 },
  { a: 7, b: 4, c: 8 },
  { a: 9, b: 6, c: 5 },
  { a: 5, b: 3, c: 7 },
] as const;

const REDACTED_BLOCKS = ["████████", "██████", "██████████", "█████"] as const;
const CIPHER_FLASH = ["0x4F 0x57", "0x00 0xFF", "0xDE 0xAD", "0x00 0x00"] as const;

interface WrappedSlideHeroProps {
  slide: WrappedSlideConfig;
  locale: string;
  question: string;
  answerHeadline: string;
  sub: string;
  guessIndex: number;
  rouletteWord: string | null;
  onGuess: () => void;
  decryptAttempts: number;
  decrypting: boolean;
  onDecrypt: () => void;
  twinIndex: number;
  hasRerolledTwin: boolean;
  onRerollTwin: () => void;
  rollingStat: string | null;
  showRevealBurst: boolean;
  shareCardCopy: WrappedShareCardCopy;
  shareBusy: "copy" | "save" | null;
  shareStatus: "copied" | "saved" | "failed" | null;
  onCopyImage: () => void;
  onSaveImage: () => void;
}

function getCardSurfaceStyle(palette: WrappedPalette): CSSProperties {
  return palette.darkText
    ? { background: "rgba(17, 17, 21, 0.09)", border: "1.5px solid rgba(17, 17, 21, 0.18)" }
    : { background: "rgba(0, 0, 0, 0.28)", border: "1.5px solid rgba(255, 255, 255, 0.18)" };
}

export default function WrappedSlideHero({
  slide,
  locale,
  question,
  answerHeadline,
  sub,
  guessIndex,
  rouletteWord,
  onGuess,
  decryptAttempts,
  decrypting,
  onDecrypt,
  twinIndex,
  hasRerolledTwin,
  onRerollTwin,
  rollingStat,
  showRevealBurst,
  shareCardCopy,
  shareBusy,
  shareStatus,
  onCopyImage,
  onSaveImage,
}: WrappedSlideHeroProps) {
  const { t } = useTranslation();
  const shareCardRef = useRef<HTMLDivElement | null>(null);
  const shareCardGlareRef = useRef<HTMLDivElement | null>(null);
  const tiltFrameRef = useRef<number | null>(null);
  const pendingTiltRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const palette = slide.palette;
  const cardSurfaceStyle = getCardSurfaceStyle(palette);
  const peakTicks = useMemo(() => formatPeakHourTicks(locale), [locale]);

  const cancelTiltFrame = useCallback(() => {
    pendingTiltRef.current = null;
    if (tiltFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(tiltFrameRef.current);
      tiltFrameRef.current = null;
    }
  }, []);

  useEffect(() => cancelTiltFrame, [cancelTiltFrame]);

  const flushShareCardTilt = useCallback(() => {
    tiltFrameRef.current = null;
    const pending = pendingTiltRef.current;
    pendingTiltRef.current = null;
    const el = shareCardRef.current;
    if (!pending || !el || prefersReducedMotion()) return;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const px = (pending.clientX - rect.left) / rect.width;
    const py = (pending.clientY - rect.top) / rect.height;
    const rx = (0.5 - py) * 14;
    const ry = (px - 0.5) * 16;
    el.style.transform = `perspective(850px) rotateX(${rx}deg) rotateY(${ry}deg)`;
    if (shareCardGlareRef.current) {
      shareCardGlareRef.current.style.setProperty("--wrapped-gx", `${px * 100}%`);
      shareCardGlareRef.current.style.setProperty("--wrapped-gy", `${py * 100}%`);
    }
  }, []);

  const handleShareCardTilt = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!shareCardRef.current) return;
      pendingTiltRef.current = { clientX: event.clientX, clientY: event.clientY };
      if (typeof requestAnimationFrame !== "function") {
        flushShareCardTilt();
        return;
      }
      if (tiltFrameRef.current === null) {
        tiltFrameRef.current = requestAnimationFrame(flushShareCardTilt);
      }
    },
    [flushShareCardTilt]
  );

  const resetShareCardTilt = useCallback(() => {
    cancelTiltFrame();
    if (shareCardRef.current) {
      shareCardRef.current.style.transform = "perspective(850px) rotateX(0deg) rotateY(0deg)";
    }
    if (shareCardGlareRef.current) {
      shareCardGlareRef.current.style.setProperty("--wrapped-gx", "50%");
      shareCardGlareRef.current.style.setProperty("--wrapped-gy", "50%");
    }
  }, [cancelTiltFrame]);

  const renderAnswerBlock = (centered = false) => (
    <div className={cn("relative space-y-2", centered && "text-center")}>
      {answerHeadline && (
        <div
          className="wrapped-reveal-headline whitespace-pre-line text-[32px] leading-[1.03] font-black tracking-tight"
          style={{ color: palette.darkText ? "#111115" : palette.accent }}
        >
          {answerHeadline}
        </div>
      )}
      <p
        className="wrapped-reveal-sub text-[14.5px] leading-relaxed font-medium"
        style={{ color: palette.muted }}
      >
        {sub}
      </p>
    </div>
  );

  switch (slide.id) {
    case "cover": {
      const lines = question.split("\n");
      return (
        <div className="flex flex-col items-center justify-center gap-5 text-center">
          <div className="relative flex h-34 w-34 items-center justify-center">
            <div
              className="wrapped-ripple pointer-events-none absolute inset-1 rounded-full border"
              style={{ borderColor: palette.accent }}
            />
            <div
              className="wrapped-anim-spin absolute inset-0 rounded-full border-2 border-dashed opacity-45"
              style={{ borderColor: palette.accent }}
            />
            <div
              className="wrapped-anim-spin-reverse absolute inset-3 rounded-full border border-dotted opacity-55"
              style={{ borderColor: "#58A7FE" }}
            />
            <div
              className="wrapped-orb-a absolute inset-1 opacity-40"
              style={{
                background: `radial-gradient(circle closest-side, ${palette.accent} 0%, transparent 100%)`,
              }}
            />
            <div className="wrapped-anim-float relative flex h-20 w-20 items-center justify-center overflow-hidden rounded-[20px] shadow-xl ring-1 ring-white/25">
              <img src={logo} alt="" className="h-20 w-20" draggable={false} />
            </div>
          </div>
          <div className="space-y-2.5">
            <h2 className="text-[38px] leading-[1.02]! font-black! tracking-tight!">
              {lines.map((line, i) => (
                <span key={i} className="wrapped-mask-wrap block">
                  <span
                    className="wrapped-mask-rise block"
                    style={{ "--mask-delay": `${i * 110}ms` } as CSSProperties}
                  >
                    {line}
                  </span>
                </span>
              ))}
            </h2>
            <p
              className="wrapped-reveal-sub text-[14.5px] leading-relaxed font-medium"
              style={{ color: palette.muted }}
            >
              {sub}
            </p>
          </div>
        </div>
      );
    }

    case "topWord": {
      const showingGuess = guessIndex >= 0;
      const isSpinning = !showingGuess && rouletteWord !== null;
      const displayWord = showingGuess
        ? t(FAKE_WORD_KEYS[guessIndex % FAKE_WORD_KEYS.length])
        : (rouletteWord ?? t("wrapped.slides.topWord.unknownValue"));
      return (
        <div className="space-y-5">
          {renderAnswerBlock(false)}
          <div
            className="wrapped-stagger-item relative overflow-hidden rounded-2xl p-4 text-center"
            style={{ ...cardSurfaceStyle, "--stagger": "160ms" } as CSSProperties}
          >
            <div className="mb-1 font-mono text-[11px] tracking-widest uppercase opacity-70">
              {showingGuess
                ? t("wrapped.slides.topWord.guessLabel")
                : t("wrapped.slides.topWord.serverResultLabel")}
            </div>
            <div className="overflow-hidden py-0.5">
              <div
                key={`word-${guessIndex}-${rouletteWord ?? "settled"}`}
                className={cn(
                  "font-mono text-2xl font-black tracking-tight",
                  isSpinning ? "wrapped-slot-tick opacity-80" : "wrapped-slot-land"
                )}
                style={{ color: palette.accent }}
              >
                {displayWord}
              </div>
            </div>
            <div className="mt-3">
              <button
                type="button"
                onClick={onGuess}
                className="wrapped-btn-sheen pointer-events-auto relative rounded-full border border-white/25 bg-white/15 px-4 py-1.5 text-xs font-semibold text-white transition-transform hover:scale-[1.04] hover:bg-white/25 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
              >
                {showingGuess
                  ? t("wrapped.slides.topWord.guessAgain")
                  : t("wrapped.slides.topWord.takeGuess")}
              </button>
            </div>
          </div>
        </div>
      );
    }

    case "peakHour":
      return (
        <div className="space-y-5">
          {renderAnswerBlock(false)}
          <div
            className="wrapped-stagger-item space-y-2 rounded-2xl p-4"
            style={{ ...cardSurfaceStyle, "--stagger": "140ms" } as CSSProperties}
          >
            <div className="flex items-center justify-between font-mono text-xs opacity-85">
              <span>{t("wrapped.slides.peakHour.chartLabel")}</span>
              <span style={{ color: palette.accent }}>--:--</span>
            </div>
            <div className="flex h-20 items-end justify-between gap-1.5 border-b border-white/20 pt-2 pb-1">
              {PEAK_BAR_CHOREOGRAPHY.map((bar, index) => (
                <div
                  key={index}
                  className="wrapped-bar-groove-crash h-1.5 flex-1 rounded-t"
                  style={
                    {
                      background: palette.accent,
                      "--peak-a": bar.a,
                      "--peak-b": bar.b,
                      "--peak-c": bar.c,
                      "--bar-delay": `${90 + index * 32}ms`,
                    } as CSSProperties
                  }
                />
              ))}
            </div>
            <div dir="ltr" className="flex justify-between font-mono text-[11px] opacity-75">
              {peakTicks.map((label) => (
                <span key={label}>{label}</span>
              ))}
            </div>
          </div>
        </div>
      );

    case "aura":
      return (
        <div className="flex flex-col items-center gap-5 text-center">
          <div className="relative flex h-36 w-36 items-center justify-center">
            <div
              className="wrapped-orb-a absolute -top-5 -start-5 h-36 w-36 opacity-60"
              style={{
                background: `radial-gradient(circle closest-side, ${palette.accent} 0%, #6C50E9 56%, transparent 100%)`,
              }}
            />
            <div
              className="wrapped-orb-b absolute -bottom-4 -end-4 h-32 w-32 opacity-45"
              style={{
                background: "radial-gradient(circle closest-side, #58A7FE 0%, transparent 100%)",
              }}
            />
            <div className="pointer-events-none absolute inset-1 rounded-full border border-white/15" />
            <span
              aria-hidden="true"
              className="wrapped-orbit-dot pointer-events-none absolute h-2.5 w-2.5 rounded-full shadow-lg"
              style={{ background: palette.accent }}
            />
            <span
              aria-hidden="true"
              className="wrapped-orbit-dot-slow pointer-events-none absolute h-2 w-2 rounded-full bg-[#58A7FE] shadow-lg"
            />
            <div
              className="wrapped-ghost-bob relative flex h-26 w-26 flex-col items-center justify-center rounded-full border border-white/25 px-2"
              style={{ background: "rgba(15, 18, 28, 0.88)" }}
            >
              <svg
                width="36"
                height="36"
                viewBox="0 0 24 24"
                fill="none"
                stroke="white"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 2a8 8 0 0 0-8 8v12l3-3 2.5 2.5L12 19l2.5 2.5L17 19l3 3V10a8 8 0 0 0-8-8z" />
                <g className="wrapped-ghost-eyes">
                  <path d="M9 10h.01" strokeWidth="2.4" />
                  <path d="M15 10h.01" strokeWidth="2.4" />
                </g>
              </svg>
              <span className="mt-1 max-w-full truncate font-mono text-[10.5px] font-bold text-white/95">
                {t("wrapped.slides.aura.badgeStat")}
              </span>
            </div>
          </div>
          {renderAnswerBlock(true)}
        </div>
      );

    case "meetingTopic": {
      const shakeClass =
        decryptAttempts === 0
          ? undefined
          : decryptAttempts % 2 === 1
            ? "wrapped-anim-shake-a"
            : "wrapped-anim-shake-b";
      return (
        <div className="space-y-5">
          {renderAnswerBlock(false)}
          <div className={shakeClass}>
            <div
              className="wrapped-stagger-item relative space-y-2.5 overflow-hidden rounded-2xl p-4 text-center"
              style={{ ...cardSurfaceStyle, "--stagger": "160ms" } as CSSProperties}
            >
              {decryptAttempts > 0 && (
                <div
                  key={`scan-${decryptAttempts}`}
                  aria-hidden="true"
                  className="wrapped-scanline pointer-events-none absolute inset-x-0 top-0 h-10"
                  style={{
                    background:
                      "linear-gradient(180deg, transparent, rgba(255, 244, 184, 0.45), transparent)",
                  }}
                />
              )}
              <div className="flex flex-wrap justify-center gap-1.5">
                {REDACTED_BLOCKS.map((block, index) => (
                  <span
                    key={index}
                    className={cn(
                      "wrapped-redacted-hatch rounded-md border px-2 py-1 font-mono text-xs transition-colors",
                      decrypting
                        ? "border-[#FFF4B8]/60 bg-black/85 text-[#FFF4B8]"
                        : "border-white/15 bg-black/75 text-white/35"
                    )}
                  >
                    {decrypting ? CIPHER_FLASH[index] : block}
                  </span>
                ))}
              </div>
              {decryptAttempts > 0 && (
                <div
                  key={`stamp-${decryptAttempts}`}
                  className="wrapped-anim-stamp inline-block rounded border-2 border-[#FFF4B8] bg-black/50 px-2.5 py-1 font-mono text-[11px] font-black tracking-wider text-[#FFF4B8]"
                >
                  {t("wrapped.slides.meetingTopic.accessDenied", { count: decryptAttempts })}
                </div>
              )}
              <div className="pt-0.5">
                <button
                  type="button"
                  onClick={onDecrypt}
                  className="wrapped-btn-sheen pointer-events-auto relative inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-bold transition-transform hover:scale-[1.04] active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/90"
                  style={{ background: palette.accent, color: "#111115" }}
                >
                  <Lock size={13} />
                  {t("wrapped.slides.meetingTopic.decryptCta")}
                </button>
              </div>
            </div>
          </div>
        </div>
      );
    }

    case "twin": {
      const twinLabel = t(FAKE_TWIN_KEYS[twinIndex % FAKE_TWIN_KEYS.length]);
      return (
        <div className="space-y-5">
          {renderAnswerBlock(true)}
          <div
            className="wrapped-stagger-item space-y-3 rounded-2xl p-4 text-center"
            style={{ ...cardSurfaceStyle, "--stagger": "150ms" } as CSSProperties}
          >
            <div className="relative mx-auto flex h-26 items-center justify-center">
              <div className="wrapped-twin-left -me-3 flex h-22 w-22 flex-col items-center justify-center rounded-full border-2 border-[#111115]/25 bg-[#2056DF] px-2 text-white shadow-md">
                <span className="text-lg leading-none font-black">?</span>
                <span className="mt-1 line-clamp-2 text-center text-[10px] leading-tight font-bold opacity-90">
                  {t("wrapped.slides.twin.youLabel")}
                </span>
              </div>
              <div
                key={`twin-circle-${twinIndex}`}
                className={cn(
                  "-ms-3 flex h-22 w-22 flex-col items-center justify-center rounded-full border-2 border-[#111115]/25 bg-[#111115] px-2 text-[#38F2D6] shadow-md",
                  hasRerolledTwin ? "wrapped-slot-land" : "wrapped-twin-right"
                )}
              >
                <span className="text-lg leading-none font-black">?</span>
                <span className="mt-1 line-clamp-2 max-w-full text-center text-[10px] leading-tight font-bold opacity-95">
                  {twinLabel}
                </span>
              </div>
              <span
                key={`match-badge-${twinIndex}`}
                className="wrapped-match-pop absolute -bottom-1 rounded-full bg-[#111115] px-3 py-0.5 font-mono text-[11px] font-black tracking-wider text-[#D8FF4E] shadow-lg"
              >
                {t("wrapped.slides.twin.matchBadge")}
              </span>
            </div>

            <div className="pt-1">
              <button
                type="button"
                onClick={onRerollTwin}
                className="wrapped-btn-sheen pointer-events-auto relative rounded-full bg-[#111115] px-4 py-1.5 text-xs font-bold text-white transition-transform hover:scale-[1.04] active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#111115]"
              >
                {t("wrapped.slides.twin.rerollCta")}
              </button>
            </div>
          </div>
        </div>
      );
    }

    case "plotTwist": {
      const isLanded = rollingStat === null;
      return (
        <div className="flex flex-col items-center gap-4 text-center">
          <div className="relative flex items-center justify-center">
            {isLanded && showRevealBurst && (
              <>
                <div
                  aria-hidden="true"
                  className="wrapped-shockwave"
                  style={{ borderColor: palette.accent }}
                />
                <div
                  aria-hidden="true"
                  className="wrapped-ripple pointer-events-none absolute h-24 w-24 rounded-full border-2"
                  style={{ borderColor: palette.accent }}
                />
              </>
            )}
            <div
              key={isLanded ? "zero-landed" : rollingStat}
              className={cn(
                "text-[72px] leading-none font-black tracking-tighter whitespace-nowrap tabular-nums",
                isLanded ? "wrapped-zero-land" : "wrapped-odometer-tick opacity-85"
              )}
              style={{ color: palette.accent }}
            >
              {rollingStat ?? t("wrapped.slides.plotTwist.bigStat")}
            </div>
          </div>
          {renderAnswerBlock(true)}
        </div>
      );
    }

    case "summary":
      return (
        <div className="space-y-4">
          <div className="space-y-1.5">
            <h2 className="wrapped-reveal-headline whitespace-pre-line text-[30px] leading-[1.04]! font-black! tracking-tight!">
              {question}
            </h2>
            <p
              className="wrapped-reveal-sub text-sm leading-relaxed font-medium"
              style={{ color: palette.muted }}
            >
              {sub}
            </p>
          </div>
          <div
            ref={shareCardRef}
            onMouseMove={handleShareCardTilt}
            onMouseLeave={resetShareCardTilt}
            className="wrapped-card-tilt pointer-events-auto relative space-y-3 overflow-hidden rounded-2xl p-4 text-start transition-transform duration-150 ease-out"
            style={cardSurfaceStyle}
          >
            <div
              ref={shareCardGlareRef}
              aria-hidden="true"
              className="wrapped-card-glare pointer-events-none absolute inset-0 opacity-25 transition-opacity"
            />
            <div className="relative grid grid-cols-2 gap-2">
              {shareCardCopy.stats.map((stat, index) => (
                <div
                  key={stat.label}
                  className="wrapped-stagger-item rounded-lg border border-white/10 bg-black/35 p-2.5"
                  style={{ "--stagger": `${90 + index * 75}ms` } as CSSProperties}
                >
                  <div className="text-[11px] opacity-65">{stat.label}</div>
                  <div
                    className="mt-0.5 font-mono text-xs font-black"
                    style={{ color: stat.mint ? "#3BF5A4" : palette.accent }}
                  >
                    {stat.value}
                  </div>
                </div>
              ))}
            </div>
            <div className="relative grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={shareBusy !== null}
                onClick={onCopyImage}
                className="wrapped-btn-sheen inline-flex items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-bold transition-transform hover:scale-[1.02] hover:brightness-105 active:scale-[0.98] disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/90"
                style={{ background: palette.accent, color: "#111115" }}
              >
                {shareBusy === "copy" ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Copy size={14} />
                )}
                {t("wrapped.actions.copyImage")}
              </button>
              <button
                type="button"
                disabled={shareBusy !== null}
                onClick={onSaveImage}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-white/20 bg-white/10 py-2 text-xs font-bold text-white transition-colors hover:bg-white/20 active:scale-[0.98] disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
              >
                {shareBusy === "save" ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Download size={14} />
                )}
                {t("wrapped.actions.savePng")}
              </button>
            </div>
            {shareStatus && (
              <div
                role="status"
                className={cn(
                  "wrapped-slot-land relative flex items-center justify-center gap-1 text-xs font-medium",
                  shareStatus === "failed" ? "text-[#FF9EB2]" : "text-[#3BF5A4]"
                )}
              >
                {shareStatus !== "failed" && <Check size={13} />}
                {t(`wrapped.shareStatus.${shareStatus}`)}
              </div>
            )}
          </div>
        </div>
      );
  }
}
