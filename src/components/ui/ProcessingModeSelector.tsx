import React from "react";
import { useTranslation } from "react-i18next";
import { Cloud, Lock } from "../icons";

interface ProcessingModeSelectorProps {
  useLocalWhisper: boolean;
  setUseLocalWhisper: (value: boolean) => void;
  className?: string;
}

export default function ProcessingModeSelector({
  useLocalWhisper,
  setUseLocalWhisper,
  className = "",
}: ProcessingModeSelectorProps) {
  const { t } = useTranslation();
  return (
    <div
      className={`relative flex p-0.5 rounded-lg bg-surface-secondary border border-default ${className}`}
    >
      {/* Sliding indicator */}
      <div
        className={`absolute top-0.5 bottom-0.5 w-[calc(50%-2px)] rounded-md bg-surface-primary dark:bg-surface-tertiary border border-default shadow-xs transition-transform duration-200 ease-out ${
          useLocalWhisper
            ? "translate-x-[calc(100%+4px)] rtl:-translate-x-[calc(100%+4px)]"
            : "translate-x-0"
        }`}
      />

      <button
        onClick={() => setUseLocalWhisper(false)}
        className={`relative z-10 flex-1 flex items-center justify-center gap-2 py-2.5 rounded-md transition-colors duration-150 ${
          !useLocalWhisper ? "text-primary" : "text-secondary hover:text-primary"
        }`}
      >
        <Cloud className="w-4 h-4" />
        <span className="text-sm font-medium">{t("common.cloud")}</span>
        {!useLocalWhisper && (
          <span className="text-xs text-green font-medium">{t("common.fast")}</span>
        )}
      </button>

      <button
        onClick={() => setUseLocalWhisper(true)}
        className={`relative z-10 flex-1 flex items-center justify-center gap-2 py-2.5 rounded-md transition-colors duration-150 ${
          useLocalWhisper ? "text-primary" : "text-secondary hover:text-primary"
        }`}
      >
        <Lock className="w-4 h-4" />
        <span className="text-sm font-medium">{t("common.local")}</span>
        {useLocalWhisper && (
          <span className="text-xs text-brand font-medium">{t("common.private")}</span>
        )}
      </button>
    </div>
  );
}
