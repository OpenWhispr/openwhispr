import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { X } from "../icons";
import { cn } from "../lib/utils";

// The bar is 40px on one line and taller when its buttons wrap on a narrow window.
const DEFAULT_BAR_HEIGHT = 40;

interface SelectionActionBarProps {
  // Every selected row, including those a search hides.
  count: number;
  // The rows shown, which Select all adds.
  total: number;
  allShownSelected: boolean;
  onSelectAll: () => void;
  onClear: () => void;
  onDelete: () => void;
  // The bottom padding the list needs while the bar floats over it: the bar
  // plus 8px on each side, so it never covers the last row.
  onClearanceChange?: (clearance: number) => void;
}

const QUIET_BUTTON_CLASS =
  "rounded-[5px] px-1 text-[11px] text-surface-primary/70 transition-colors hover:text-surface-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-surface-primary/40";

function QuietButton({
  onClick,
  children,
  ariaLabel,
  className,
}: {
  onClick: () => void;
  children: ReactNode;
  ariaLabel?: string;
  className?: string;
}): ReactElement {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      onClick={onClick}
      className={cn(QUIET_BUTTON_CLASS, className)}
    >
      {children}
    </button>
  );
}

export function SelectionActionBar({
  count,
  total,
  allShownSelected,
  onSelectAll,
  onClear,
  onDelete,
  onClearanceChange,
}: SelectionActionBarProps): ReactElement {
  const { t } = useTranslation();
  const barRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(DEFAULT_BAR_HEIGHT);

  useEffect(() => {
    const bar = barRef.current;
    if (!bar || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setHeight(bar.offsetHeight || DEFAULT_BAR_HEIGHT));
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);

  useEffect(() => onClearanceChange?.(height + 16), [height, onClearanceChange]);

  return (
    <div
      ref={barRef}
      role="group"
      aria-label={t("dictionary.shared.selection.label")}
      // Pulled up across the column's 12px gap so it floats inside the list's
      // clearance, 8px above the list's bottom edge.
      style={{ marginTop: -(height + 20) }}
      className="sticky bottom-3 z-20 flex min-h-10 w-[min(100%,40rem)] flex-wrap items-center justify-between gap-x-3 gap-y-1 self-center rounded-lg bg-text-primary py-1.5 ps-3 pe-2 text-surface-primary shadow-lg animate-in fade-in-0 slide-in-from-bottom-2"
    >
      <span className="flex min-w-0 items-center gap-1.5 text-[11px]">
        <span aria-live="polite" className="shrink-0 font-medium tabular-nums">
          {t("dictionary.shared.selection.count", { count })}
        </span>
        {!allShownSelected && total > 0 && (
          <>
            <span aria-hidden="true" className="text-surface-primary/40">
              ·
            </span>
            <span className="truncate">
              <QuietButton onClick={onSelectAll}>
                {t("dictionary.shared.selection.selectAll", { total })}
              </QuietButton>
            </span>
          </>
        )}
      </span>
      <span className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2.5 gap-y-1">
        <QuietButton onClick={onDelete}>{t("dictionary.shared.actions.delete")}</QuietButton>
        <QuietButton
          onClick={onClear}
          ariaLabel={t("dictionary.shared.selection.clear")}
          className="grid size-6 place-items-center px-0"
        >
          <X size={12} />
        </QuietButton>
      </span>
    </div>
  );
}
