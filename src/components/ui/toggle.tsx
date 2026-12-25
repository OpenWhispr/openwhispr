import React from "react";

interface ToggleProps {
  id?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
  size?: "default" | "sm";
}

export const Toggle = ({
  id,
  checked,
  onChange,
  disabled = false,
  ariaLabel,
  size = "default",
}: ToggleProps) => {
  const getTrackClasses = () => {
    if (disabled) {
      return checked ? "bg-brand-solid/40" : "bg-text-secondary/20";
    }
    return checked
      ? "bg-brand-solid hover:bg-brand-solid/90"
      : "bg-text-secondary/30 hover:bg-text-secondary/40";
  };

  const trackSize = size === "sm" ? "h-4.5 w-8 shrink-0" : "h-6 w-11 shrink-0";
  const thumbSize =
    size === "sm"
      ? `h-3.5 w-3.5 ${checked ? "translate-x-4 rtl:-translate-x-4" : "translate-x-0.5 rtl:-translate-x-0.5"}`
      : `h-4 w-4 ${checked ? "translate-x-6 rtl:-translate-x-6" : "translate-x-1 rtl:-translate-x-1"}`;

  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={() => !disabled && onChange(!checked)}
      disabled={disabled}
      className={`relative inline-flex ${trackSize} items-center rounded-full transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/40 focus-visible:ring-offset-1 ${getTrackClasses()} ${
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"
      }`}
    >
      <span
        className={`inline-block transform rounded-full transition-transform duration-150 ${thumbSize} ${
          disabled ? "bg-text-secondary/50" : "bg-text-on-solid shadow-sm"
        }`}
      />
    </button>
  );
};
