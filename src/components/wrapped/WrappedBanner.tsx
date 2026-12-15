import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import logo from "../../assets/logo.svg";
import { ArrowRight, X } from "../icons";
import { cn } from "../lib/utils";
import "../../styles/wrapped.css";

interface WrappedBannerProps {
  onOpen: () => void;
  onDismiss: () => void;
}

function useWindowActive(): boolean {
  const [active, setActive] = useState(() =>
    typeof document === "undefined" ? true : !document.hidden
  );

  useEffect(() => {
    const onFocus = () => setActive(!document.hidden);
    const onBlur = () => setActive(false);
    const onVisibility = () => setActive(!document.hidden && document.hasFocus());

    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return active;
}

export default function WrappedBanner({ onOpen, onDismiss }: WrappedBannerProps) {
  const { t } = useTranslation();
  const isWindowActive = useWindowActive();

  return (
    <div
      className={cn(
        "relative mb-3 flex flex-wrap items-center gap-4 overflow-hidden rounded-2xl border border-white/15 px-5 py-4 text-white shadow-sm sm:flex-nowrap",
        !isWindowActive && "wrapped-paused"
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
        className="wrapped-orb-a pointer-events-none absolute -top-14 end-16 h-40 w-40 opacity-25 blur-3xl"
        style={{ background: "#D8FF4E" }}
        aria-hidden="true"
      />
      <div
        className="wrapped-orb-b pointer-events-none absolute -bottom-16 start-20 h-36 w-36 opacity-25 blur-3xl"
        style={{ background: "#6C50E9" }}
        aria-hidden="true"
      />
      <svg
        aria-hidden="true"
        className="wrapped-anim-spin pointer-events-none absolute -end-4 -top-4 opacity-20"
        width="88"
        height="88"
        viewBox="0 0 64 64"
        fill="none"
      >
        <path d="M32 2L38 24L60 22L42 36L52 56L32 44L12 56L22 36L4 22L26 24L32 2Z" fill="#D8FF4E" />
      </svg>

      <div className="wrapped-anim-float relative flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-[11px] shadow-md ring-1 ring-white/25">
        <img src={logo} alt="" className="h-11 w-11" draggable={false} />
      </div>

      <div className="relative min-w-0 flex-1 pe-4">
        <div className="mb-1 flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[#D8FF4E]/15 px-2.5 py-0.5 font-mono text-[11px] font-bold tracking-wider text-[#D8FF4E] uppercase">
            <span className={isWindowActive ? "animate-pulse" : undefined} aria-hidden="true">
              ●
            </span>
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
          className="wrapped-btn-sheen inline-flex h-9 items-center gap-1.5 rounded-full bg-[#D8FF4E] px-4 text-xs font-extrabold tracking-tight text-[#111115] shadow-sm transition-transform hover:scale-[1.03] hover:brightness-105 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D8FF4E]/80"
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
