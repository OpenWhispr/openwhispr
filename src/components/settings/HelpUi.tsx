import type { ButtonHTMLAttributes, ReactElement, ReactNode } from "react";
import { cn } from "../lib/utils";
import { Loader2, type IconComponent } from "../icons";
export function HelpBlock({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}): ReactElement {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-base font-medium text-primary">{title}</h3>
      {children}
    </section>
  );
}

export function HelpBox({
  children,
  padded,
}: {
  children: ReactNode;
  padded?: "rows" | "details";
}): ReactElement {
  return (
    <div
      className={cn(
        "overflow-hidden rounded-[10px] bg-surface-secondary",
        padded === "details" && "px-3 py-2"
      )}
    >
      {children}
    </div>
  );
}

/** A workspace's plan while it loads: the block title and its box. */
export function HelpRow({ children }: { children: ReactNode }): ReactElement {
  return (
    <div className="flex items-center justify-between gap-3 border-t border-default px-4 py-3.5 first:border-t-0">
      {children}
    </div>
  );
}

export function PillButton({
  variant,
  icon: Icon,
  busy = false,
  className,
  children,
  disabled,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant: "primary" | "secondary";
  icon?: IconComponent;
  busy?: boolean;
}): ReactElement {
  return (
    <button
      {...rest}
      type={type}
      data-variant={variant}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={cn(
        "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full text-xs font-medium outline-none transition-[opacity,background-color,color] focus-visible:ring-2 focus-visible:ring-focus/30 disabled:cursor-not-allowed disabled:opacity-60",
        variant === "primary"
          ? "bg-brand-solid px-3.5 py-2 text-on-solid enabled:hover:bg-brand-solid/90"
          : "bg-surface-tertiary px-4 py-2 text-secondary enabled:hover:text-primary",
        className
      )}
    >
      {busy ? (
        <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
      ) : (
        Icon && <Icon aria-hidden="true" className="size-3.5" />
      )}
      {children}
    </button>
  );
}
