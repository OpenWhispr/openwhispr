import { memo, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import logo from "../../assets/logo.svg";
import { ArrowRight, X } from "../icons";
import { cn } from "../lib/utils";
import { useWindowActive } from "./useWindowActive";
import "../../styles/wrapped.css";

interface WrappedBannerProps {
  onOpen: () => void;
  onDismiss: () => void;
  paused?: boolean;
}

function WrappedBanner({ onOpen, onDismiss, paused = false }: WrappedBannerProps) {
  const { t } = useTranslation();
  const bannerRef = useRef<HTMLDivElement | null>(null);
  const [isInViewport, setIsInViewport] = useState(true);
  const isWindowActive = useWindowActive(!paused);

  useEffect(() => {
    const node = bannerRef.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) setIsInViewport(entry.isIntersecting);
      },
      { threshold: 0 }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const isBannerActive = !paused && isWindowActive && isInViewport;

  return (
    <div
      ref={bannerRef}
      className={cn(
        "wrapped-banner relative mb-3 flex flex-wrap items-center gap-4 overflow-hidden rounded-2xl border border-white/15 px-5 py-4 text-white shadow-sm sm:flex-nowrap",
        !isBannerActive && "wrapped-paused"
      )}
      style={{
        backgroundImage: "linear-gradient(125deg, #121318 0%, #1B2142 52%, #2056DF 100%)",
        backgroundOrigin: "border-box",
        backgroundRepeat: "no-repeat",
      }}
    >
      <div
        className="wrapped-dots pointer-events-none absolute inset-0 opacity-45"
        aria-hidden="true"
      />
      <div
        className="pointer-events-none absolute -top-24 end-4 h-64 w-64 rounded-full"
        style={{
          background:
            "radial-gradient(circle, rgba(216, 255, 78, 0.24) 0%, rgba(216, 255, 78, 0.08) 38%, transparent 70%)",
        }}
        aria-hidden="true"
      />
      <div
        className="pointer-events-none absolute -bottom-24 start-8 h-60 w-60 rounded-full"
        style={{
          background:
            "radial-gradient(circle, rgba(108, 80, 233, 0.28) 0%, rgba(108, 80, 233, 0.08) 40%, transparent 70%)",
        }}
        aria-hidden="true"
      />
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute -end-4 -top-4 rotate-12 opacity-20"
        width="88"
        height="88"
        viewBox="0 0 64 64"
        fill="none"
      >
        <path d="M32 2L38 24L60 22L42 36L52 56L32 44L12 56L22 36L4 22L26 24L32 2Z" fill="#D8FF4E" />
      </svg>

      <div className="relative flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-[11px] shadow-md ring-1 ring-white/25">
        <img src={logo} alt="" className="h-11 w-11" draggable={false} />
      </div>

      <div className="relative min-w-0 flex-1 pe-4">
        <div className="mb-1 flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[#D8FF4E]/15 px-2.5 py-0.5 font-mono text-[11px] font-bold tracking-wider text-[#D8FF4E] uppercase">
            <span aria-hidden="true">●</span>
            {t("wrapped.banner.badge")}
          </span>
        </div>
        <p className="brand-heading text-[17px] leading-snug font-bold! tracking-tight! text-white">
          {t("wrapped.banner.title")}
        </p>
      </div>

      <div className="relative flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={onOpen}
          className="wrapped-btn-sheen-hover inline-flex h-9 items-center gap-1.5 rounded-full bg-[#D8FF4E] px-4 text-xs font-extrabold tracking-tight text-[#111115] shadow-sm transition-transform hover:scale-[1.03] hover:brightness-105 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D8FF4E]/80"
        >
          <span>{t("wrapped.banner.cta")}</span>
          <ArrowRight size={14} className="rtl:rotate-180" />
        </button>
        <button
          type="button"
          onClick={onDismiss}
          aria-label={t("common.close")}
          className="flex h-8 w-8 items-center justify-center rounded-full text-white/60 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
        >
          <X size={15} />
        </button>
      </div>
    </div>
  );
}

export default memo(WrappedBanner);
