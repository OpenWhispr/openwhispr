import {
  type CSSProperties,
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import confetti from "canvas-confetti";
import logo from "../../assets/logo.svg";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  Download,
  Loader2,
  Lock,
  RotateCcw,
  X,
} from "../icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { cn } from "../lib/utils";
import {
  createWrappedShareCardPng,
  WRAPPED_SLIDES,
  type WrappedShareCardCopy,
  type WrappedSlideConfig,
} from "./wrappedSlides";
import "../../styles/wrapped.css";

interface WrappedDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const FAKE_WORD_KEYS = [
  "wrapped.guesses.sourdough",
  "wrapped.guesses.circleBack",
  "wrapped.guesses.synergy",
  "wrapped.guesses.literally",
  "wrapped.guesses.perMyLastEmail",
  "wrapped.guesses.touchBase",
] as const;

const FAKE_TWIN_KEYS = [
  "wrapped.twins.everyone",
  "wrapped.twins.someoneOnMute",
  "wrapped.twins.strangerInTokyo",
  "wrapped.twins.yourNeighbor",
  "wrapped.twins.anotherGhost",
] as const;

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
const SPARK_ANGLES = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330] as const;
const EQ_BAR_DELAYS = [0, 130, 260, 180, 70] as const;
const PLOT_TWIST_ODOMETER = ["9.4 GB", "2.1 GB", "418 MB", "64 MB", "890 KB", "14 KB"] as const;

export default function WrappedDialog({ open, onOpenChange }: WrappedDialogProps) {
  const { t } = useTranslation();
  const [slideIndex, setSlideIndex] = useState(0);
  const [direction, setDirection] = useState<"next" | "prev">("next");
  const [revealed, setRevealed] = useState(true);
  const [revealBurstKey, setRevealBurstKey] = useState(0);
  const [guessIndex, setGuessIndex] = useState(-1);
  const [rouletteWord, setRouletteWord] = useState<string | null>(null);
  const [decryptAttempts, setDecryptAttempts] = useState(0);
  const [decrypting, setDecrypting] = useState(false);
  const [twinIndex, setTwinIndex] = useState(0);
  const [rollingStat, setRollingStat] = useState<string | null>(null);
  const [parallax, setParallax] = useState({ x: 0, y: 0 });
  const [cardTilt, setCardTilt] = useState({ rx: 0, ry: 0, gx: 50, gy: 50 });
  const [shareBusy, setShareBusy] = useState<"copy" | "save" | null>(null);
  const [shareStatus, setShareStatus] = useState<"copied" | "saved" | "failed" | null>(null);
  const decryptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const celebratedRef = useRef(false);

  const slide: WrappedSlideConfig = WRAPPED_SLIDES[slideIndex];
  const palette = slide.palette;
  const isWaitingReveal = !slide.isCover && !revealed;

  const resetInteractionState = useCallback(() => {
    setGuessIndex(-1);
    setRouletteWord(null);
    setDecryptAttempts(0);
    setDecrypting(false);
    setTwinIndex(0);
    setRollingStat(null);
    setCardTilt({ rx: 0, ry: 0, gx: 50, gy: 50 });
    setShareStatus(null);
  }, []);

  const revealNow = useCallback(() => {
    setRevealed(true);
    setRevealBurstKey((prev) => prev + 1);
  }, []);

  const goToSlide = useCallback(
    (nextIndex: number, startRevealed: boolean) => {
      const clamped = Math.max(0, Math.min(WRAPPED_SLIDES.length - 1, nextIndex));
      setDirection(clamped >= slideIndex ? "next" : "prev");
      resetInteractionState();
      setSlideIndex(clamped);
      setRevealed(startRevealed || Boolean(WRAPPED_SLIDES[clamped].isCover));
    },
    [resetInteractionState, slideIndex]
  );

  const advance = useCallback(() => {
    if (!slide.isCover && !revealed) {
      revealNow();
      return;
    }
    if (slideIndex < WRAPPED_SLIDES.length - 1) {
      goToSlide(slideIndex + 1, false);
    }
  }, [goToSlide, revealNow, revealed, slide.isCover, slideIndex]);

  const goBack = useCallback(() => {
    if (slideIndex > 0) {
      goToSlide(slideIndex - 1, true);
    }
  }, [goToSlide, slideIndex]);

  const replay = useCallback(() => {
    celebratedRef.current = false;
    setDirection("next");
    goToSlide(0, true);
  }, [goToSlide]);

  useEffect(() => {
    if (!open) return;
    celebratedRef.current = false;
    setDirection("next");
    setSlideIndex(0);
    setRevealed(true);
    setRevealBurstKey(0);
    setParallax({ x: 0, y: 0 });
    resetInteractionState();
  }, [open, resetInteractionState]);

  useEffect(() => {
    return () => {
      if (decryptTimerRef.current !== null) clearTimeout(decryptTimerRef.current);
    };
  }, []);

  // Slide 2 (Top Word): Rapid slot-machine roulette on reveal before crashing into "?????"
  useEffect(() => {
    if (!open || slide.id !== "topWord" || !revealed || guessIndex >= 0) return;
    const steps = [0, 2, 1, 3, 4];
    const delays = [0, 75, 160, 265, 390];
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    steps.forEach((wordIdx, i) => {
      timers.push(
        setTimeout(() => {
          setRouletteWord(t(FAKE_WORD_KEYS[wordIdx]));
        }, delays[i])
      );
    });
    timers.push(
      setTimeout(() => {
        setRouletteWord(null);
      }, 540)
    );
    return () => timers.forEach((id) => clearTimeout(id));
  }, [guessIndex, open, revealed, slide.id, t]);

  // Slide 7 (Plot Twist): High-speed odometer countdown crashing into 0 KB + dual confetti cannons
  useEffect(() => {
    if (!open || slide.id !== "plotTwist" || !revealed) return;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const delays = [0, 65, 140, 225, 325, 440];
    PLOT_TWIST_ODOMETER.forEach((step, idx) => {
      timers.push(setTimeout(() => setRollingStat(step), delays[idx]));
    });
    timers.push(
      setTimeout(() => {
        setRollingStat(null);
        if (!celebratedRef.current) {
          celebratedRef.current = true;
          const colors = ["#D8FF4E", "#3BF5A4", "#2056DF", "#FF5E7E", "#FFFFFF"];
          void confetti({
            particleCount: 55,
            angle: 62,
            spread: 58,
            origin: { x: 0.25, y: 0.6 },
            colors,
            zIndex: 100,
            disableForReducedMotion: true,
          });
          void confetti({
            particleCount: 55,
            angle: 118,
            spread: 58,
            origin: { x: 0.75, y: 0.6 },
            colors,
            zIndex: 100,
            disableForReducedMotion: true,
          });
        }
      }, 575)
    );
    return () => timers.forEach((id) => clearTimeout(id));
  }, [open, revealed, slide.id]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowRight") {
        event.preventDefault();
        advance();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        goBack();
      } else if (event.key === " " && isWaitingReveal) {
        event.preventDefault();
        revealNow();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [advance, goBack, isWaitingReveal, open, revealNow]);

  const handleStageMouseMove = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const nx = (event.clientX - rect.left) / rect.width - 0.5;
    const ny = (event.clientY - rect.top) / rect.height - 0.5;
    setParallax({ x: nx * 14, y: ny * 14 });
  }, []);

  const handleStageMouseLeave = useCallback(() => {
    setParallax({ x: 0, y: 0 });
  }, []);

  const handleShareCardTilt = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const px = (event.clientX - rect.left) / rect.width;
    const py = (event.clientY - rect.top) / rect.height;
    setCardTilt({
      rx: (0.5 - py) * 14,
      ry: (px - 0.5) * 16,
      gx: px * 100,
      gy: py * 100,
    });
  }, []);

  const resetShareCardTilt = useCallback(() => {
    setCardTilt({ rx: 0, ry: 0, gx: 50, gy: 50 });
  }, []);

  const shareCardCopy = useMemo<WrappedShareCardCopy>(
    () => ({
      badge: t("wrapped.shareCard.badge"),
      headlineLine1: t("wrapped.shareCard.headlineLine1"),
      headlineLine2: t("wrapped.shareCard.headlineLine2"),
      stats: [
        {
          label: t("wrapped.shareCard.statWordLabel"),
          value: t("wrapped.shareCard.statWordValue"),
          sub: t("wrapped.shareCard.statWordSub"),
        },
        {
          label: t("wrapped.shareCard.statTwinLabel"),
          value: t("wrapped.shareCard.statTwinValue"),
          sub: t("wrapped.shareCard.statTwinSub"),
        },
        {
          label: t("wrapped.shareCard.statAuraLabel"),
          value: t("wrapped.shareCard.statAuraValue"),
          sub: t("wrapped.shareCard.statAuraSub"),
        },
        {
          label: t("wrapped.shareCard.statCloudLabel"),
          value: t("wrapped.shareCard.statCloudValue"),
          sub: t("wrapped.shareCard.statCloudSub"),
          mint: true,
        },
      ],
      footerLeft: t("wrapped.shareCard.footerLeft"),
      footerRight: t("wrapped.shareCard.footerRight"),
    }),
    [t]
  );

  const handleCopyImage = useCallback(async () => {
    setShareBusy("copy");
    setShareStatus(null);
    try {
      const dataUrl = createWrappedShareCardPng(shareCardCopy);
      if (window.electronAPI?.copyLeaderboardImage) {
        const result = await window.electronAPI.copyLeaderboardImage(dataUrl);
        if (!result.success) throw new Error(result.error || "Copy failed");
      } else if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
        const blob = await (await fetch(dataUrl)).blob();
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      } else {
        throw new Error("Clipboard image copy is unavailable");
      }
      setShareStatus("copied");
    } catch {
      setShareStatus("failed");
    } finally {
      setShareBusy(null);
    }
  }, [shareCardCopy]);

  const handleSaveImage = useCallback(async () => {
    setShareBusy("save");
    setShareStatus(null);
    try {
      const dataUrl = createWrappedShareCardPng(shareCardCopy);
      if (window.electronAPI?.saveLeaderboardImage) {
        const result = await window.electronAPI.saveLeaderboardImage(
          dataUrl,
          "openwhispr-unwrapped-2026.png"
        );
        if (!result.success) throw new Error(result.error || "Save failed");
        if (!result.canceled) setShareStatus("saved");
      } else {
        const link = document.createElement("a");
        link.href = dataUrl;
        link.download = "openwhispr-unwrapped-2026.png";
        link.click();
        setShareStatus("saved");
      }
    } catch {
      setShareStatus("failed");
    } finally {
      setShareBusy(null);
    }
  }, [shareCardCopy]);

  const triggerDecryptAttempt = useCallback(() => {
    setDecrypting(true);
    setDecryptAttempts((prev) => prev + 1);
    if (decryptTimerRef.current !== null) clearTimeout(decryptTimerRef.current);
    decryptTimerRef.current = setTimeout(() => setDecrypting(false), 260);
  }, []);

  const cardSurfaceStyle = palette.darkText
    ? { background: "rgba(17, 17, 21, 0.09)", border: "1.5px solid rgba(17, 17, 21, 0.18)" }
    : { background: "rgba(0, 0, 0, 0.28)", border: "1.5px solid rgba(255, 255, 255, 0.18)" };

  const eyebrow = t(`wrapped.slides.${slide.id}.eyebrow`);
  const question = t(`wrapped.slides.${slide.id}.question`);
  const answerHeadline = slide.isCover ? "" : t(`wrapped.slides.${slide.id}.answerHeadline`);
  const sub = t(`wrapped.slides.${slide.id}.sub`);

  const renderAnswerHero = () => {
    const answerBlock = (centered = false) => (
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
                className="wrapped-orb-a absolute inset-4 rounded-full opacity-35 blur-md"
                style={{ background: palette.accent }}
              />
              <div className="wrapped-brand-tile wrapped-anim-float relative flex h-20 w-20 items-center justify-center overflow-hidden rounded-[22px]">
                <img src={logo} alt="" className="h-20 w-20" draggable={false} />
              </div>
            </div>
            <div className="space-y-2.5">
              <h2 className="text-[38px] leading-[1.02] font-black tracking-tight">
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
            {answerBlock(false)}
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
                  onClick={() => {
                    setRouletteWord(null);
                    setGuessIndex((prev) => (prev + 1) % FAKE_WORD_KEYS.length);
                  }}
                  className="wrapped-btn-sheen relative z-30 rounded-full border border-white/25 bg-white/15 px-4 py-1.5 text-xs font-semibold text-white transition-transform hover:scale-[1.04] hover:bg-white/25 active:scale-95"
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
            {answerBlock(false)}
            <div
              className="wrapped-stagger-item space-y-2 rounded-2xl p-4"
              style={{ ...cardSurfaceStyle, "--stagger": "140ms" } as CSSProperties}
            >
              <div className="flex items-center justify-between font-mono text-xs opacity-80">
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
              <div className="flex justify-between font-mono text-[11px] opacity-65">
                <span>12AM</span>
                <span>6AM</span>
                <span>12PM</span>
                <span>6PM</span>
              </div>
            </div>
          </div>
        );

      case "aura":
        return (
          <div className="flex flex-col items-center gap-5 text-center">
            <div className="relative flex h-36 w-36 items-center justify-center">
              <div
                className="wrapped-orb-a absolute -inset-4 rounded-full opacity-60 blur-xl"
                style={{
                  background: `radial-gradient(circle at 30% 30%, ${palette.accent}, #6C50E9 58%, transparent 78%)`,
                }}
              />
              <div
                className="wrapped-orb-b absolute -inset-2 rounded-full opacity-45 blur-lg"
                style={{
                  background: "radial-gradient(circle at 75% 70%, #58A7FE, transparent 68%)",
                }}
              />
              {/* Orbiting ring + satellite dots */}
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
                className="wrapped-ghost-bob relative flex h-24 w-24 flex-col items-center justify-center rounded-full border border-white/25 backdrop-blur-md"
                style={{ background: "rgba(15, 18, 28, 0.65)" }}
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
                <span className="mt-1 font-mono text-[11px] font-bold text-white/95">
                  {t("wrapped.slides.aura.badgeStat")}
                </span>
              </div>
            </div>
            {answerBlock(true)}
          </div>
        );

      case "meetingTopic":
        return (
          <div className="space-y-5">
            {answerBlock(false)}
            <div
              key={decryptAttempts > 0 ? `topic-shake-${decryptAttempts}` : "topic-idle"}
              className={cn(
                "wrapped-stagger-item relative space-y-2.5 overflow-hidden rounded-2xl p-4 text-center",
                decryptAttempts > 0 && "wrapped-anim-shake"
              )}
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
                      "wrapped-stagger-item wrapped-redacted-hatch rounded-md border px-2 py-1 font-mono text-xs transition-colors",
                      decrypting
                        ? "border-[#FFF4B8]/60 bg-black/85 text-[#FFF4B8]"
                        : "border-white/15 bg-black/75 text-white/35"
                    )}
                    style={{ "--stagger": `${180 + index * 55}ms` } as CSSProperties}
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
                  onClick={triggerDecryptAttempt}
                  className="wrapped-btn-sheen relative z-30 inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-bold transition-transform hover:scale-[1.04] active:scale-95"
                  style={{ background: palette.accent, color: "#111115" }}
                >
                  <Lock size={13} />
                  {t("wrapped.slides.meetingTopic.decryptCta")}
                </button>
              </div>
            </div>
          </div>
        );

      case "twin": {
        const twinLabel = t(FAKE_TWIN_KEYS[twinIndex % FAKE_TWIN_KEYS.length]);
        return (
          <div className="space-y-5">
            {answerBlock(true)}
            <div
              className="wrapped-stagger-item space-y-3 rounded-2xl p-4 text-center"
              style={{ ...cardSurfaceStyle, "--stagger": "150ms" } as CSSProperties}
            >
              {/* Venn merge of two anonymous silhouettes */}
              <div className="relative mx-auto flex h-24 items-center justify-center">
                <div className="wrapped-twin-left -me-4 flex h-20 w-20 flex-col items-center justify-center rounded-full border-2 border-[#111115]/25 bg-[#2056DF] text-white shadow-md">
                  <span className="text-lg font-black">?</span>
                  <span className="text-[10px] font-bold opacity-85">
                    {t("wrapped.slides.twin.youLabel")}
                  </span>
                </div>
                <div
                  key={`twin-circle-${twinIndex}`}
                  className={cn(
                    "-ms-4 flex h-20 w-20 flex-col items-center justify-center rounded-full border-2 border-[#111115]/25 bg-[#111115] px-1.5 text-[#38F2D6] shadow-md",
                    twinIndex === 0 ? "wrapped-twin-right" : "wrapped-slot-land"
                  )}
                >
                  <span className="text-lg font-black">?</span>
                  <span className="max-w-full truncate text-[10px] font-bold opacity-90">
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
                  onClick={() => setTwinIndex((prev) => (prev + 1) % FAKE_TWIN_KEYS.length)}
                  className="wrapped-btn-sheen relative z-30 rounded-full bg-[#111115] px-4 py-1.5 text-xs font-bold text-white transition-transform hover:scale-[1.04] active:scale-95"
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
              {isLanded && (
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
                  "text-[76px] leading-none font-black tracking-tighter tabular-nums",
                  isLanded ? "wrapped-zero-land" : "wrapped-odometer-tick opacity-85"
                )}
                style={{ color: palette.accent }}
              >
                {rollingStat ?? t("wrapped.slides.plotTwist.bigStat")}
              </div>
            </div>
            {answerBlock(true)}
            <div
              className="wrapped-stagger-item inline-flex items-center gap-2 rounded-full px-3.5 py-1 text-xs font-semibold"
              style={{ ...cardSurfaceStyle, "--stagger": "260ms" } as CSSProperties}
            >
              <span className="h-2 w-2 animate-pulse rounded-full bg-[#3BF5A4]" />
              {t("wrapped.slides.plotTwist.architecturePill")}
            </div>
          </div>
        );
      }

      case "summary":
        return (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <h2 className="wrapped-reveal-headline whitespace-pre-line text-[30px] leading-[1.04] font-black tracking-tight">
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
              onMouseMove={handleShareCardTilt}
              onMouseLeave={resetShareCardTilt}
              className="relative z-30 space-y-3 overflow-hidden rounded-2xl p-4 text-start transition-transform duration-150 ease-out"
              style={{
                ...cardSurfaceStyle,
                transform: `perspective(850px) rotateX(${cardTilt.rx}deg) rotateY(${cardTilt.ry}deg)`,
              }}
            >
              {/* Dynamic holographic glare following cursor */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 opacity-25 transition-opacity"
                style={{
                  background: `radial-gradient(circle at ${cardTilt.gx}% ${cardTilt.gy}%, rgba(216, 255, 78, 0.5), transparent 60%)`,
                }}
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
                  onClick={() => void handleCopyImage()}
                  className="wrapped-btn-sheen inline-flex items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-bold transition-transform hover:scale-[1.02] hover:brightness-105 active:scale-[0.98] disabled:opacity-60"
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
                  onClick={() => void handleSaveImage()}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-white/20 bg-white/10 py-2 text-xs font-bold text-white transition-colors hover:bg-white/20 active:scale-[0.98] disabled:opacity-60"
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
  };

  const slideEnterClass = direction === "next" ? "wrapped-enter-next" : "wrapped-enter-prev";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        hideCloseButton
        className="w-[min(92vw,396px)] max-w-[396px] gap-0 overflow-hidden rounded-[28px] border border-white/15 bg-transparent p-0 shadow-2xl"
      >
        <DialogTitle className="sr-only">{t("wrapped.dialogTitle")}</DialogTitle>
        <DialogDescription className="sr-only">{t("wrapped.dialogDescription")}</DialogDescription>

        <div
          onMouseMove={handleStageMouseMove}
          onMouseLeave={handleStageMouseLeave}
          className="relative flex h-[min(86vh,640px)] min-h-[540px] w-full select-none flex-col justify-between overflow-hidden px-6 pt-16 pb-5 transition-colors duration-500"
          style={{ background: palette.bg, color: palette.text }}
        >
          {/* Beat-drop flash on reveal */}
          {!slide.isCover && revealBurstKey > 0 && (
            <div
              key={`flash-${revealBurstKey}`}
              aria-hidden="true"
              className="wrapped-curtain-flash absolute inset-0 z-10"
              style={{
                background: `radial-gradient(circle at 50% 52%, ${palette.accent}, transparent 68%)`,
              }}
            />
          )}

          {/* Progress segments */}
          <div className="absolute inset-x-3.5 top-3 z-30 flex gap-1.5">
            {WRAPPED_SLIDES.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                aria-label={t("wrapped.actions.goToSlide", { number: idx + 1 })}
                onClick={() => goToSlide(idx, idx <= slideIndex)}
                className="h-1 flex-1 cursor-pointer overflow-hidden rounded-full"
                style={{
                  background: palette.darkText ? "rgba(0,0,0,0.18)" : "rgba(255,255,255,0.28)",
                }}
              >
                <div
                  className="h-full rounded-full transition-all duration-300 ease-out"
                  style={{
                    width: idx <= slideIndex ? "100%" : "0%",
                    background: palette.darkText ? "#111115" : "#FFFFFF",
                  }}
                />
              </button>
            ))}
          </div>

          {/* Top brand header & close */}
          <div className="absolute inset-x-4 top-6.5 z-30 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="flex h-6 w-6 items-center justify-center overflow-hidden rounded-md shadow-sm ring-1 ring-white/25">
                <img src={logo} alt="" className="h-6 w-6" draggable={false} />
              </div>
              <span
                className="text-xs font-semibold tracking-tight opacity-95"
                style={{ color: palette.darkText ? "#111115" : "#FFFFFF" }}
              >
                {t("wrapped.headerLabel")}
              </span>
            </div>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              aria-label={t("common.close")}
              className="flex h-7 w-7 items-center justify-center rounded-full opacity-85 backdrop-blur-md transition-all hover:scale-105 hover:opacity-100"
              style={{
                background: palette.darkText ? "rgba(0,0,0,0.12)" : "rgba(0,0,0,0.28)",
                color: palette.darkText ? "#111115" : "#FFFFFF",
                border: palette.darkText
                  ? "1px solid rgba(0,0,0,0.14)"
                  : "1px solid rgba(255,255,255,0.16)",
              }}
            >
              <X size={14} />
            </button>
          </div>

          {/* Full-bleed Spotify-Wrapped-style kinetic background layer with subtle parallax */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 overflow-hidden transition-transform duration-200 ease-out"
            style={{ transform: `translate3d(${parallax.x}px, ${parallax.y}px, 0)` }}
          >
            <div
              className={cn(
                "absolute -inset-6 opacity-55",
                palette.darkText ? "wrapped-dots-dark" : "wrapped-dots"
              )}
            />
            <div
              className="wrapped-orb-a absolute -top-16 -end-16 h-60 w-60 opacity-40 blur-2xl"
              style={{ background: palette.secondary }}
            />
            <div
              className="wrapped-orb-b absolute -bottom-20 -start-14 h-64 w-64 opacity-30 blur-2xl"
              style={{ background: palette.accent }}
            />

            {/* Drifting diagonal Wrapped stripe bands */}
            <div
              className={cn(
                "absolute -inset-6 opacity-70",
                palette.darkText ? "wrapped-pattern-stripes-dark" : "wrapped-pattern-stripes"
              )}
            />

            {/* Layered flowing wavy contour ribbons */}
            <svg
              className="wrapped-contour-drift absolute -inset-x-10 top-[14%] w-[125%] opacity-18"
              viewBox="0 0 480 220"
              fill="none"
            >
              <path
                d="M-20 40 C 75 -10, 165 110, 260 55 C 345 5, 410 85, 500 30"
                stroke={palette.accent}
                strokeWidth="3"
                strokeLinecap="round"
              />
              <path
                d="M-20 74 C 75 24, 165 144, 260 89 C 345 39, 410 119, 500 64"
                stroke={palette.accent}
                strokeWidth="2.5"
                strokeLinecap="round"
                opacity="0.72"
              />
              <path
                d="M-20 108 C 75 58, 165 178, 260 123 C 345 73, 410 153, 500 98"
                stroke={palette.accent}
                strokeWidth="2"
                strokeLinecap="round"
                opacity="0.45"
              />
            </svg>

            {/* Oscillating bold Wrapped wave ribbon */}
            <svg
              className="wrapped-ribbon-wave absolute -bottom-6 -inset-x-8 w-[120%] opacity-22"
              viewBox="0 0 460 120"
              fill="none"
            >
              <path
                d="M-20 80 C 80 10, 170 125, 260 55 C 340 -5, 400 95, 480 40"
                stroke={palette.accent}
                strokeWidth="16"
                strokeLinecap="round"
              />
            </svg>

            {/* Floating geometric accent capsule */}
            <div
              className="wrapped-anim-float absolute top-[34%] -start-5 h-7 w-20 -rotate-12 rounded-full border-2 opacity-22"
              style={{ borderColor: palette.accent }}
            />

            {/* Spinning geometric starburst + floating ring */}
            <svg
              className="wrapped-anim-spin absolute top-14 end-2 opacity-25"
              width="62"
              height="62"
              viewBox="0 0 64 64"
              fill="none"
            >
              <path
                d="M32 2L38 24L60 22L42 36L52 56L32 44L12 56L22 36L4 22L26 24L32 2Z"
                fill={palette.accent}
              />
            </svg>
            <svg
              className="wrapped-anim-float absolute bottom-16 start-2 opacity-20"
              width="46"
              height="46"
              viewBox="0 0 42 42"
              fill="none"
            >
              <circle
                cx="21"
                cy="21"
                r="16"
                stroke={palette.accent}
                strokeWidth="4"
                strokeDasharray="8 6"
              />
            </svg>
          </div>

          {/* Edge tap zones */}
          {slideIndex > 0 && (
            <button
              type="button"
              onClick={goBack}
              aria-label={t("wrapped.actions.previous")}
              className="absolute inset-y-20 start-0 z-20 w-[16%] bg-transparent focus:outline-none"
            />
          )}
          {(isWaitingReveal || slideIndex < WRAPPED_SLIDES.length - 1) && (
            <button
              type="button"
              onClick={advance}
              aria-label={
                isWaitingReveal ? t("wrapped.actions.revealAnswer") : t("wrapped.actions.next")
              }
              className="absolute inset-y-20 end-0 z-20 w-[16%] bg-transparent focus:outline-none"
            />
          )}

          {/* TOP: Eyebrow + Masked Kinetic Question */}
          <div key={`${slide.id}-top`} className={cn(slideEnterClass, "relative z-10 space-y-2")}>
            <span
              className="inline-block rounded-full px-2.5 py-0.5 text-[11px] font-bold tracking-wider uppercase"
              style={{ background: palette.pillBg, color: palette.pillText }}
            >
              {eyebrow}
            </span>
            {!slide.isCover && (
              <div className="wrapped-mask-wrap">
                <h2 className="wrapped-mask-rise whitespace-pre-line text-[22px] leading-[1.18] font-extrabold tracking-tight">
                  {question}
                </h2>
              </div>
            )}
          </div>

          {/* CENTER STAGE: Drumroll Beat or Choreographed Answer Hero */}
          {isWaitingReveal ? (
            <div
              key={`${slide.id}-drumroll`}
              onClick={revealNow}
              className="relative z-30 flex flex-1 cursor-pointer flex-col items-center justify-center gap-5 text-center"
            >
              <div className="relative flex h-24 w-24 items-center justify-center">
                <div
                  aria-hidden="true"
                  className="wrapped-ripple pointer-events-none absolute inset-0 rounded-full border-2"
                  style={{ borderColor: palette.accent }}
                />
                <div
                  aria-hidden="true"
                  className="wrapped-ripple-delayed pointer-events-none absolute inset-0 rounded-full border-2"
                  style={{ borderColor: palette.accent }}
                />
                <div
                  className="wrapped-wiggle relative flex h-18 w-18 items-center justify-center rounded-full border-2 border-dashed text-3xl font-black"
                  style={{
                    borderColor: palette.accent,
                    color: palette.accent,
                    background: palette.darkText ? "rgba(0,0,0,0.08)" : "rgba(255,255,255,0.09)",
                  }}
                >
                  ?
                </div>
              </div>
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  revealNow();
                }}
                className="wrapped-btn-sheen inline-flex items-center gap-1.5 rounded-full px-6 py-2.5 text-sm font-black tracking-tight shadow-xl transition-transform hover:scale-[1.06] hover:brightness-105 active:scale-95"
                style={{
                  background: palette.accent,
                  color: palette.darkText ? "#FFFFFF" : "#111115",
                }}
              >
                <span>{t("wrapped.actions.revealAnswer")}</span>
                <ArrowRight size={15} />
              </button>
              <div className="flex items-center gap-2 opacity-75">
                <div className="flex h-3.5 items-end gap-0.5" aria-hidden="true">
                  {EQ_BAR_DELAYS.map((delay, idx) => (
                    <span
                      key={idx}
                      className="wrapped-eq-bar h-3.5 w-1 rounded-full"
                      style={
                        {
                          background: palette.accent,
                          "--eq-delay": `${delay}ms`,
                        } as CSSProperties
                      }
                    />
                  ))}
                </div>
                <span className="font-mono text-xs">{t("wrapped.drumroll")}</span>
              </div>
            </div>
          ) : (
            <div
              key={`${slide.id}-hero-${revealBurstKey}`}
              className="relative z-10 flex flex-1 flex-col justify-center py-3"
            >
              {/* Expanding beat-drop shockwave + 12 radial sparks on reveal */}
              {!slide.isCover && revealBurstKey > 0 && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 overflow-visible"
                >
                  <div className="wrapped-shockwave" style={{ borderColor: palette.accent }} />
                  {SPARK_ANGLES.map((angle) => (
                    <span
                      key={angle}
                      className="wrapped-spark"
                      style={
                        {
                          background: palette.accent,
                          "--spark-angle": `${angle}deg`,
                        } as CSSProperties
                      }
                    />
                  ))}
                </div>
              )}
              {renderAnswerHero()}
            </div>
          )}

          {/* BOTTOM: Clean Navigation Only */}
          <div className="relative z-30 flex items-center justify-between gap-2 pt-1">
            {slideIndex > 0 ? (
              <button
                type="button"
                onClick={goBack}
                aria-label={t("wrapped.actions.previous")}
                className="inline-flex h-8 items-center gap-1 rounded-full px-3 text-xs font-semibold transition-all hover:scale-[1.03] active:scale-95"
                style={{
                  background: palette.darkText ? "rgba(0,0,0,0.09)" : "rgba(255,255,255,0.12)",
                }}
              >
                <ArrowLeft size={13} />
                <span>{t("wrapped.actions.back")}</span>
              </button>
            ) : (
              <span />
            )}

            {!isWaitingReveal &&
              (slideIndex < WRAPPED_SLIDES.length - 1 ? (
                <button
                  type="button"
                  onClick={advance}
                  className="wrapped-btn-sheen inline-flex h-8 items-center gap-1.5 rounded-full px-4 text-xs font-extrabold transition-transform hover:scale-[1.05] hover:brightness-105 active:scale-95"
                  style={{
                    background: palette.accent,
                    color: palette.darkText ? "#FFFFFF" : "#111115",
                  }}
                >
                  <span>
                    {slideIndex === 0 ? t("wrapped.actions.start") : t("wrapped.actions.next")}
                  </span>
                  <ArrowRight size={13} />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={replay}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-4 text-xs font-semibold text-white transition-all hover:scale-[1.04] hover:bg-white/20 active:scale-95"
                >
                  <RotateCcw size={12} />
                  <span>{t("wrapped.actions.replay")}</span>
                </button>
              ))}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
