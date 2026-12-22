import React, { useState, useRef, useEffect, useCallback } from "react";
import { createPortal } from "react-dom";
import { cn } from "../lib/utils";

function isKeyboardFocus(target: EventTarget): boolean {
  try {
    return target instanceof Element && target.matches(":focus-visible");
  } catch {
    // An engine that can't parse the selector shows no tooltip on focus.
    return false;
  }
}

interface TooltipProps {
  children: React.ReactNode;
  content: string;
  className?: string;
}

export const Tooltip = ({ children, content, className }: TooltipProps) => {
  const [isVisible, setIsVisible] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);

  const updatePosition = useCallback(() => {
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    setPosition({
      top: rect.top,
      left: rect.left + rect.width / 2,
    });
  }, []);

  useEffect(() => {
    if (!isVisible) return;
    updatePosition();
  }, [isVisible, updatePosition]);

  // Adjust if tooltip overflows viewport edges
  useEffect(() => {
    if (!isVisible || !position || !tooltipRef.current) return;
    const tooltip = tooltipRef.current;
    const tooltipRect = tooltip.getBoundingClientRect();

    let adjustedLeft = position.left;
    if (tooltipRect.left < 4) {
      adjustedLeft = tooltipRect.width / 2 + 4;
    } else if (tooltipRect.right > window.innerWidth - 4) {
      adjustedLeft = window.innerWidth - tooltipRect.width / 2 - 4;
    }

    if (adjustedLeft !== position.left) {
      setPosition((prev) => (prev ? { ...prev, left: adjustedLeft } : prev));
    }
  }, [isVisible, position]);

  return (
    <>
      <div
        ref={triggerRef}
        className={cn("relative inline-flex", className)}
        onMouseEnter={() => setIsVisible(true)}
        onMouseLeave={() => setIsVisible(false)}
        // Keyboard focus only: the focus a dialog or menu hands back when it
        // closes isn't :focus-visible, so it doesn't pop a tooltip.
        onFocus={(event) => {
          if (isKeyboardFocus(event.target)) setIsVisible(true);
        }}
        onBlur={() => setIsVisible(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setIsVisible(false);
        }}
      >
        {children}
      </div>
      {isVisible &&
        position &&
        createPortal(
          <div
            ref={tooltipRef}
            className="fixed px-2.5 py-1.5 text-xs font-medium text-primary bg-surface-primary border border-default rounded-md whitespace-nowrap z-[9999] shadow-lg animate-in fade-in-0 zoom-in-95 duration-150 pointer-events-none"
            style={{
              top: position.top,
              left: position.left,
              transform: "translate(-50%, calc(-100% - 8px))",
            }}
          >
            {content}
            <div className="absolute top-full left-1/2 -translate-x-1/2 w-0 h-0 border-l-4 border-r-4 border-t-4 border-transparent border-t-surface-primary" />
          </div>,
          document.body
        )}
    </>
  );
};
