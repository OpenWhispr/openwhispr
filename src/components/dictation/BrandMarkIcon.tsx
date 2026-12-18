import React from "react";

interface BrandMarkIconProps {
  size?: number;
  className?: string;
}

/**
 * Waveform brand mark. Draws in `currentColor` so it follows the
 * neutral foreground treatment of the surface that contains it.
 */
export function BrandMarkIcon({ size = 24, className }: BrandMarkIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <rect x="3" y="8.75" width="2.4" height="6.5" rx="1.2" fill="currentColor" />
      <rect x="6.9" y="5.5" width="2.4" height="13" rx="1.2" fill="currentColor" />
      <rect x="10.8" y="2.5" width="2.4" height="19" rx="1.2" fill="currentColor" />
      <rect x="14.7" y="5.5" width="2.4" height="13" rx="1.2" fill="currentColor" />
      <rect x="18.6" y="8.75" width="2.4" height="6.5" rx="1.2" fill="currentColor" />
    </svg>
  );
}
