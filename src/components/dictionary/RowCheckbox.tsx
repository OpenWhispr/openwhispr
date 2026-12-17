import type { MouseEvent, ReactElement } from "react";
import { cn } from "../lib/utils";

interface RowCheckboxProps {
  checked: boolean | "mixed";
  // The click event carries shiftKey, which a list uses to tick a range.
  onToggle: (event: MouseEvent<HTMLButtonElement>) => void;
  label: string;
  className?: string;
}

function CheckboxBox({ checked }: { checked: boolean | "mixed" }): ReactElement {
  if (checked) {
    return (
      <svg className="size-3.5 shrink-0" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect width="16" height="16" rx="4" className="fill-brand-solid" />
        <path
          d={checked === "mixed" ? "M4 8H12" : "M12 5L6.5 10.5L4 8"}
          stroke="white"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <span
      className="size-3.5 shrink-0 rounded-[4px] border border-text-primary/30"
      aria-hidden="true"
    />
  );
}

// A native button, so Space and Enter toggle it without extra key handling.
export function RowCheckbox({
  checked,
  onToggle,
  label,
  className,
}: RowCheckboxProps): ReactElement {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      onClick={onToggle}
      className={cn(
        "flex items-center rounded-[5px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/20",
        className
      )}
    >
      <CheckboxBox checked={checked} />
    </button>
  );
}
