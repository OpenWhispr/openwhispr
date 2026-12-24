import type { ReactElement } from "react";
import { cn } from "../lib/utils";

interface GuidedTapBeaconProps {
  /** Override positioning or radius if the parent does not define a border radius. */
  className?: string;
}

/**
 * Perimeter pulse highlight around a target control (pointer-events-none so clicks
 * pass straight through and the control's label stays fully legible).
 */
export default function GuidedTapBeacon({ className }: GuidedTapBeaconProps): ReactElement {
  return (
    <span
      aria-hidden="true"
      className={cn("pointer-events-none absolute inset-0 z-20 rounded-[inherit]", className)}
    >
      <span className="guided-beacon-ring absolute -inset-[4px] rounded-[inherit] border-2 border-brand-solid" />
      <span className="guided-beacon-border absolute -inset-[4px] rounded-[inherit] border-2 border-brand-solid" />
    </span>
  );
}
