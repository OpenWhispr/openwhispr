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
import { useUiLocale } from "../../hooks/useUiLocale";
import { isArrowKey, logicalArrowKey } from "../../lib/arrowKeys";
import { ArrowLeft, ArrowRight, RotateCcw, X } from "../icons";
import { cn } from "../lib/utils";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { hasLayerAbove } from "../ui/useDismissGuard";
import { useWindowActive } from "./useWindowActive";
import WrappedSlideHero from "./WrappedSlideHero";
import {
  createWrappedShareCardPng,
  FAKE_TWIN_KEYS,
  FAKE_WORD_KEYS,
  formatOdometerSteps,
  prefersReducedMotion,
  WRAPPED_SHARE_FILENAME,
  WRAPPED_SLIDES,
  type WrappedShareCardCopy,
  type WrappedSlideConfig,
} from "./wrappedSlides";
import "../../styles/wrapped.css";

interface WrappedDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const SPARK_ANGLES = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330] as const;
const EQ_BAR_DELAYS = [0, 130, 260, 180, 70] as const;

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return (
    el.isContentEditable ||
    el.tagName === "INPUT" ||
    el.tagName === "TEXTAREA" ||
    el.tagName === "SELECT"
  );
}

function isInteractiveControl(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el?.closest) return false;
  return Boolean(el.closest("button, a, [role='button'], [role='menuitem']"));
}

function getDocumentDir(): "ltr" | "rtl" {
  return typeof document !== "undefined" && document.documentElement.dir === "rtl" ? "rtl" : "ltr";
}

export default function WrappedDialog({ open, onOpenChange }: WrappedDialogProps) {
  const { t } = useTranslation();
  const locale = useUiLocale();
  const [slideIndex, setSlideIndex] = useState(0);
  const [direction, setDirection] = useState<"next" | "prev">("next");
  const [revealed, setRevealed] = useState(true);
  const [revealBurstKey, setRevealBurstKey] = useState(0);
  const [guessIndex, setGuessIndex] = useState(-1);
  const [rouletteWord, setRouletteWord] = useState<string | null>(null);
  const [decryptAttempts, setDecryptAttempts] = useState(0);
  const [decrypting, setDecrypting] = useState(false);
  const [twinIndex, setTwinIndex] = useState(0);
  const [hasRerolledTwin, setHasRerolledTwin] = useState(false);
  const [rollingStat, setRollingStat] = useState<string | null>(null);
  const [shareBusy, setShareBusy] = useState<"copy" | "save" | null>(null);
  const [shareStatus, setShareStatus] = useState<"copied" | "saved" | "failed" | null>(null);

  const decryptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const parallaxFrameRef = useRef<number | null>(null);
  const pendingParallaxRef = useRef<{
    clientX: number;
    clientY: number;
    target: HTMLDivElement;
  } | null>(null);
  const celebratedRef = useRef(false);
  const stageBgRef = useRef<HTMLDivElement | null>(null);
  const dialogContentRef = useRef<HTMLDivElement | null>(null);
  const primaryActionRef = useRef<HTMLButtonElement | null>(null);
  const isWindowActive = useWindowActive(open);
  const isWindowActiveRef = useRef(isWindowActive);
  isWindowActiveRef.current = isWindowActive;

  const slide: WrappedSlideConfig = WRAPPED_SLIDES[slideIndex];
  const palette = slide.palette;
  const isWaitingReveal = !slide.isCover && !revealed;
  const odometerSteps = useMemo(() => formatOdometerSteps(locale), [locale]);

  const clearDecryptTimer = useCallback(() => {
    if (decryptTimerRef.current !== null) {
      clearTimeout(decryptTimerRef.current);
      decryptTimerRef.current = null;
    }
  }, []);

  const resetInteractionState = useCallback(() => {
    clearDecryptTimer();
    setGuessIndex(-1);
    setRouletteWord(null);
    setDecryptAttempts(0);
    setDecrypting(false);
    setTwinIndex(0);
    setHasRerolledTwin(false);
    setRollingStat(null);
    setShareStatus(null);
  }, [clearDecryptTimer]);

  const revealNow = useCallback(() => {
    if (!prefersReducedMotion()) {
      if (slide.id === "topWord") {
        setRouletteWord(t(FAKE_WORD_KEYS[0]));
      } else if (slide.id === "plotTwist") {
        setRollingStat(odometerSteps[0] ?? null);
      }
    }
    setRevealed(true);
    setRevealBurstKey((prev) => prev + 1);
  }, [odometerSteps, slide.id, t]);

  const goToSlide = useCallback(
    (nextIndex: number, startRevealed: boolean) => {
      const clamped = Math.max(0, Math.min(WRAPPED_SLIDES.length - 1, nextIndex));
      setDirection(clamped >= slideIndex ? "next" : "prev");
      resetInteractionState();
      setRevealBurstKey(0);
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

  const cancelParallaxFrame = useCallback(() => {
    pendingParallaxRef.current = null;
    if (parallaxFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(parallaxFrameRef.current);
      parallaxFrameRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!open) {
      clearDecryptTimer();
      cancelParallaxFrame();
      confetti.reset?.();
      return;
    }
    celebratedRef.current = false;
    setDirection("next");
    setSlideIndex(0);
    setRevealed(true);
    setRevealBurstKey(0);
    if (stageBgRef.current) {
      stageBgRef.current.style.transform = "translate3d(0px, 0px, 0)";
    }
    resetInteractionState();
  }, [cancelParallaxFrame, clearDecryptTimer, open, resetInteractionState]);

  useEffect(() => {
    if (open && !isWindowActive) {
      confetti.reset?.();
    }
  }, [isWindowActive, open]);

  useEffect(() => {
    return () => {
      clearDecryptTimer();
      cancelParallaxFrame();
      confetti.reset?.();
    };
  }, [cancelParallaxFrame, clearDecryptTimer]);

  // Slide 2 (Top Word): Rapid slot-machine roulette on reveal before landing on "?????"
  useEffect(() => {
    if (!open || slide.id !== "topWord" || !revealed || guessIndex >= 0) return;
    if (prefersReducedMotion()) {
      setRouletteWord(null);
      return;
    }
    const steps = [0, 2, 1, 3, 4];
    const delays = [0, 160, 340, 550, 800];
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    steps.forEach((wordIdx, i) => {
      if (i === 0) return;
      timers.push(
        setTimeout(() => {
          setRouletteWord(t(FAKE_WORD_KEYS[wordIdx]));
        }, delays[i])
      );
    });
    timers.push(
      setTimeout(() => {
        setRouletteWord(null);
      }, 1100)
    );
    return () => timers.forEach((id) => clearTimeout(id));
  }, [guessIndex, open, revealed, slide.id, t]);

  // Slide 7 (Plot Twist): High-speed odometer countdown crashing into 0 KB + confetti
  useEffect(() => {
    if (!open || slide.id !== "plotTwist" || !revealed) return;
    if (prefersReducedMotion()) {
      setRollingStat(null);
      return;
    }
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const delays = [0, 65, 140, 225, 325, 440];
    odometerSteps.forEach((step, idx) => {
      if (idx === 0) return;
      timers.push(setTimeout(() => setRollingStat(step), delays[idx]));
    });
    timers.push(
      setTimeout(() => {
        setRollingStat(null);
        if (!celebratedRef.current && isWindowActiveRef.current) {
          celebratedRef.current = true;
          const colors = ["#D8FF4E", "#3BF5A4", "#2056DF", "#FF5E7E", "#FFFFFF"];
          void Promise.resolve(
            confetti({
              particleCount: 55,
              angle: 62,
              spread: 58,
              origin: { x: 0.25, y: 0.6 },
              colors,
              zIndex: 100,
              disableForReducedMotion: true,
            })
          ).catch(() => {});
          void Promise.resolve(
            confetti({
              particleCount: 55,
              angle: 118,
              spread: 58,
              origin: { x: 0.75, y: 0.6 },
              colors,
              zIndex: 100,
              disableForReducedMotion: true,
            })
          ).catch(() => {});
        }
      }, 575)
    );
    return () => timers.forEach((id) => clearTimeout(id));
  }, [odometerSteps, open, revealed, slide.id]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      if (hasLayerAbove(dialogContentRef.current, document)) return;

      if (isArrowKey(event.key)) {
        const logical = logicalArrowKey(event.key, getDocumentDir());
        if (logical === "ArrowRight") {
          event.preventDefault();
          advance();
        } else if (logical === "ArrowLeft") {
          event.preventDefault();
          goBack();
        }
      } else if (event.key === " " && isWaitingReveal && !isInteractiveControl(event.target)) {
        event.preventDefault();
        revealNow();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [advance, goBack, isWaitingReveal, open, revealNow]);

  const flushParallax = useCallback(() => {
    parallaxFrameRef.current = null;
    const pending = pendingParallaxRef.current;
    pendingParallaxRef.current = null;
    const el = stageBgRef.current;
    if (!pending || !el || prefersReducedMotion()) return;
    const rect = pending.target.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const px = ((pending.clientX - rect.left) / rect.width - 0.5) * 14;
    const py = ((pending.clientY - rect.top) / rect.height - 0.5) * 14;
    el.style.transform = `translate3d(${px}px, ${py}px, 0)`;
  }, []);

  const handleStageMouseMove = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!stageBgRef.current) return;
      pendingParallaxRef.current = {
        clientX: event.clientX,
        clientY: event.clientY,
        target: event.currentTarget,
      };
      if (typeof requestAnimationFrame !== "function") {
        flushParallax();
        return;
      }
      if (parallaxFrameRef.current === null) {
        parallaxFrameRef.current = requestAnimationFrame(flushParallax);
      }
    },
    [flushParallax]
  );

  const handleStageMouseLeave = useCallback(() => {
    cancelParallaxFrame();
    const el = stageBgRef.current;
    if (!el) return;
    el.style.transform = "translate3d(0px, 0px, 0)";
  }, [cancelParallaxFrame]);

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
          mint: true,
        },
      ],
      footerLeft: t("wrapped.shareCard.footerLeft"),
    }),
    [t]
  );

  const handleCopyImage = useCallback(async () => {
    setShareBusy("copy");
    setShareStatus(null);
    try {
      const dataUrl = createWrappedShareCardPng(shareCardCopy, {
        locale,
        dir: getDocumentDir(),
      });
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
    } catch (error) {
      console.error("[WrappedDialog] Failed to copy Wrapped card:", error);
      setShareStatus("failed");
    } finally {
      setShareBusy(null);
    }
  }, [locale, shareCardCopy]);

  const handleSaveImage = useCallback(async () => {
    setShareBusy("save");
    setShareStatus(null);
    try {
      const dataUrl = createWrappedShareCardPng(shareCardCopy, {
        locale,
        dir: getDocumentDir(),
      });
      if (window.electronAPI?.saveLeaderboardImage) {
        const result = await window.electronAPI.saveLeaderboardImage(
          dataUrl,
          WRAPPED_SHARE_FILENAME
        );
        if (!result.success) throw new Error(result.error || "Save failed");
        if (!result.canceled) setShareStatus("saved");
      } else {
        const link = document.createElement("a");
        link.href = dataUrl;
        link.download = WRAPPED_SHARE_FILENAME;
        link.click();
        setShareStatus("saved");
      }
    } catch (error) {
      console.error("[WrappedDialog] Failed to save Wrapped card:", error);
      setShareStatus("failed");
    } finally {
      setShareBusy(null);
    }
  }, [locale, shareCardCopy]);

  const handleGuess = useCallback(() => {
    setRouletteWord(null);
    setGuessIndex((prev) => (prev + 1) % FAKE_WORD_KEYS.length);
  }, []);

  const handleRerollTwin = useCallback(() => {
    setHasRerolledTwin(true);
    setTwinIndex((prev) => (prev + 1) % FAKE_TWIN_KEYS.length);
  }, []);

  const triggerDecryptAttempt = useCallback(() => {
    setDecrypting(true);
    setDecryptAttempts((prev) => prev + 1);
    clearDecryptTimer();
    decryptTimerRef.current = setTimeout(() => {
      decryptTimerRef.current = null;
      setDecrypting(false);
    }, 260);
  }, [clearDecryptTimer]);

  const eyebrow = t(`wrapped.slides.${slide.id}.eyebrow`);
  const question = t(`wrapped.slides.${slide.id}.question`);
  const answerHeadline = slide.isCover ? "" : t(`wrapped.slides.${slide.id}.answerHeadline`);
  const sub = t(`wrapped.slides.${slide.id}.sub`);
  const slideEnterClass = direction === "next" ? "wrapped-enter-next" : "wrapped-enter-prev";
  const showRevealBurst = !slide.isCover && revealed && revealBurstKey > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={dialogContentRef}
        hideCloseButton
        onOpenAutoFocus={(event) => {
          if (primaryActionRef.current) {
            event.preventDefault();
            primaryActionRef.current.focus();
          }
        }}
        className="w-[min(92vw,396px)] max-w-[396px] gap-0 overflow-hidden rounded-[28px] border border-white/15! bg-transparent p-0 shadow-2xl! dark:border-white/15!"
      >
        <DialogTitle className="sr-only">{t("wrapped.dialogTitle")}</DialogTitle>
        <DialogDescription className="sr-only">{t("wrapped.dialogDescription")}</DialogDescription>

        <div
          data-wrapped-stage=""
          onMouseMove={handleStageMouseMove}
          onMouseLeave={handleStageMouseLeave}
          className={cn(
            "relative flex h-[min(86vh,640px)] max-h-[calc(100vh-2rem)] w-full select-none flex-col justify-between overflow-hidden px-6 pt-16 pb-5 transition-colors duration-500",
            !isWindowActive && "wrapped-paused"
          )}
          style={{ background: palette.bg, color: palette.text }}
        >
          {/* Beat-drop flash on reveal */}
          {showRevealBurst && (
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
                aria-current={idx === slideIndex ? "step" : undefined}
                onClick={() => {
                  if (idx === slideIndex) return;
                  goToSlide(idx, idx < slideIndex);
                }}
                className="h-1 flex-1 cursor-pointer overflow-hidden rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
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
              className="flex h-7 w-7 items-center justify-center rounded-full opacity-85 transition-all hover:scale-105 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
              style={{
                background: palette.darkText ? "rgba(0,0,0,0.14)" : "rgba(0,0,0,0.42)",
                color: palette.darkText ? "#111115" : "#FFFFFF",
                border: palette.darkText
                  ? "1px solid rgba(0,0,0,0.14)"
                  : "1px solid rgba(255,255,255,0.16)",
              }}
            >
              <X size={14} />
            </button>
          </div>

          {/* Full-bleed kinetic background layer with direct-transform parallax */}
          <div
            ref={stageBgRef}
            aria-hidden="true"
            className="wrapped-stage-bg pointer-events-none absolute inset-0 overflow-hidden transition-transform duration-200 ease-out"
          >
            <div
              className={cn(
                "absolute -inset-6 opacity-55",
                palette.darkText ? "wrapped-dots-dark" : "wrapped-dots"
              )}
            />
            <div
              className="wrapped-orb-a absolute -top-28 -end-28 h-88 w-88 opacity-40"
              style={{
                background: `radial-gradient(circle closest-side, ${palette.secondary} 0%, transparent 100%)`,
              }}
            />
            <div
              className="wrapped-orb-b absolute -bottom-32 -start-26 h-92 w-92 opacity-30"
              style={{
                background: `radial-gradient(circle closest-side, ${palette.accent} 0%, transparent 100%)`,
              }}
            />
            <div
              className={cn(
                "absolute -inset-20 opacity-70",
                palette.darkText ? "wrapped-pattern-stripes-dark" : "wrapped-pattern-stripes"
              )}
            />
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
            <div
              className="wrapped-anim-float absolute top-[34%] -start-5 h-7 w-20 -rotate-12 rounded-full border-2 opacity-22"
              style={{ borderColor: palette.accent }}
            />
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

          {/* Edge tap zones (below interactive hero buttons at z-20; excluded from Tab order) */}
          {slideIndex > 0 && (
            <button
              type="button"
              tabIndex={-1}
              aria-hidden="true"
              onClick={goBack}
              className="absolute inset-y-20 start-0 z-10 w-[16%] bg-transparent focus:outline-none"
            />
          )}
          {(isWaitingReveal || slideIndex < WRAPPED_SLIDES.length - 1) && (
            <button
              type="button"
              tabIndex={-1}
              aria-hidden="true"
              onClick={advance}
              className="absolute inset-y-20 end-0 z-10 w-[16%] bg-transparent focus:outline-none"
            />
          )}

          {/* TOP: Eyebrow + Masked Kinetic Question */}
          <div
            key={`${slide.id}-top`}
            className={cn(slideEnterClass, "pointer-events-none relative z-20 shrink-0 space-y-2")}
          >
            <span
              className="inline-block rounded-full px-2.5 py-0.5 text-[11px] font-bold tracking-wider uppercase"
              style={{ background: palette.pillBg, color: palette.pillText }}
            >
              {eyebrow}
            </span>
            {!slide.isCover && (
              <div className="wrapped-mask-wrap">
                <h2 className="wrapped-mask-rise whitespace-pre-line text-[22px] leading-[1.18]! font-extrabold! tracking-tight!">
                  {question}
                </h2>
              </div>
            )}
          </div>

          {/* Reveal beat-drop shockwave & radial sparks (outside scroll container so scale transforms never trigger scrollbars) */}
          {showRevealBurst && (
            <div
              key={`burst-${slide.id}-${revealBurstKey}`}
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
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

          {/* CENTER STAGE: Drumroll Beat or Choreographed Answer Hero */}
          {isWaitingReveal ? (
            <div
              key={`${slide.id}-drumroll`}
              onClick={revealNow}
              className="relative z-20 mx-[12%] flex min-h-0 flex-1 cursor-pointer flex-col items-center justify-center gap-5 text-center"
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
                className="wrapped-btn-sheen inline-flex items-center gap-1.5 rounded-full px-6 py-2.5 text-sm font-black tracking-tight shadow-xl transition-transform hover:scale-[1.06] hover:brightness-105 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/90"
                style={{
                  background: palette.accent,
                  color: palette.darkText ? "#FFFFFF" : "#111115",
                }}
              >
                <span>{t("wrapped.actions.revealAnswer")}</span>
                <ArrowRight size={15} className="rtl:rotate-180" />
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
              className="pointer-events-none relative z-20 flex min-h-0 flex-1 flex-col justify-center overflow-x-hidden overflow-y-auto py-3"
            >
              <WrappedSlideHero
                slide={slide}
                locale={locale}
                question={question}
                answerHeadline={answerHeadline}
                sub={sub}
                guessIndex={guessIndex}
                rouletteWord={rouletteWord}
                onGuess={handleGuess}
                decryptAttempts={decryptAttempts}
                decrypting={decrypting}
                onDecrypt={triggerDecryptAttempt}
                twinIndex={twinIndex}
                hasRerolledTwin={hasRerolledTwin}
                onRerollTwin={handleRerollTwin}
                rollingStat={rollingStat}
                showRevealBurst={showRevealBurst}
                shareCardCopy={shareCardCopy}
                shareBusy={shareBusy}
                shareStatus={shareStatus}
                onCopyImage={() => void handleCopyImage()}
                onSaveImage={() => void handleSaveImage()}
              />
            </div>
          )}

          {/* BOTTOM: Clean Navigation Only */}
          <div className="relative z-30 flex shrink-0 items-center justify-between gap-2 pt-1">
            {slideIndex > 0 ? (
              <button
                type="button"
                onClick={goBack}
                aria-label={t("wrapped.actions.previous")}
                className="inline-flex h-8 items-center gap-1 rounded-full px-3 text-xs font-semibold transition-all hover:scale-[1.03] active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
                style={{
                  background: palette.darkText ? "rgba(0,0,0,0.09)" : "rgba(255,255,255,0.12)",
                }}
              >
                <ArrowLeft size={13} className="rtl:rotate-180" />
                <span>{t("wrapped.actions.back")}</span>
              </button>
            ) : (
              <span />
            )}

            {!isWaitingReveal &&
              (slideIndex < WRAPPED_SLIDES.length - 1 ? (
                <button
                  ref={slideIndex === 0 ? primaryActionRef : undefined}
                  type="button"
                  onClick={advance}
                  className="wrapped-btn-sheen inline-flex h-8 items-center gap-1.5 rounded-full px-4 text-xs font-extrabold transition-transform hover:scale-[1.05] hover:brightness-105 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/90"
                  style={{
                    background: palette.accent,
                    color: palette.darkText ? "#FFFFFF" : "#111115",
                  }}
                >
                  <span>
                    {slideIndex === 0 ? t("wrapped.actions.start") : t("wrapped.actions.next")}
                  </span>
                  <ArrowRight size={13} className="rtl:rotate-180" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={replay}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-4 text-xs font-semibold text-white transition-all hover:scale-[1.04] hover:bg-white/20 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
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
