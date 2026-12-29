import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, Check, CheckCircle2, X } from "../icons";
import { cn } from "../lib/utils";
import type { ToastActionConfig } from "./useToast";
import { TOAST_ACTION_ICONS } from "./toastActionIcons";

export interface ToastCardProps {
  title?: string;
  description?: string;
  descriptionHotkey?: string;
  /** Extra content under the description: a recovery command, technical details. */
  children?: ReactNode;
  actions: ToastActionConfig[];
  onAction: (action: ToastActionConfig) => ReturnType<ToastActionConfig["onClick"]>;
  onActionPendingChange?: (pending: boolean) => void;
  onDismiss?: () => void;
  progressDuration?: number;
  progressPaused?: boolean;
  ready?: boolean;
  /** "alert" interrupts a screen reader; "status" waits for it to finish speaking. */
  role?: "alert" | "status";
  /** Adds a status icon; a toast that is neither success nor failure has none. */
  tone?: "success" | "error";
  ref?: Ref<HTMLElement>;
}

function ToastCardAction({
  action,
  primary,
  onAction,
  onPendingChange,
}: {
  action: ToastActionConfig;
  primary: boolean;
  onAction: ToastCardProps["onAction"];
  onPendingChange?: (pending: boolean) => void;
}) {
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<boolean | undefined>();
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(resetTimer.current);
      if (pendingRef.current) onPendingChange?.(false);
    };
  }, [onPendingChange]);

  const handleClick = async () => {
    if (pendingRef.current) return;
    if (!action.feedback && !action.pendingLabel) {
      return onAction(action);
    }
    pendingRef.current = true;
    setPending(true);
    onPendingChange?.(true);
    if (action.feedback) {
      setResult(undefined);
      clearTimeout(resetTimer.current);
    }
    let outcome: void | boolean;
    try {
      outcome = await onAction(action);
    } catch {
      outcome = false;
    } finally {
      pendingRef.current = false;
      onPendingChange?.(false);
      if (mountedRef.current) setPending(false);
    }
    if (!action.feedback || !mountedRef.current || typeof outcome !== "boolean") return;
    setResult(outcome);
    resetTimer.current = setTimeout(() => setResult(undefined), 1800);
  };

  const Icon = result === true ? Check : action.icon ? TOAST_ACTION_ICONS[action.icon] : null;
  const label =
    pending && action.pendingLabel
      ? action.pendingLabel
      : result === true
        ? action.feedback?.successLabel
        : result === false
          ? action.feedback?.failureLabel
          : action.label;
  return (
    <button
      type="button"
      onClick={() => void handleClick()}
      disabled={pending}
      title={action.iconOnly ? label : undefined}
      className={cn(
        "inline-flex h-8 min-w-0 shrink-0 items-center justify-center gap-1.5 rounded-full",
        action.iconOnly ? "w-8" : "px-4",
        "text-sm font-medium transition-[background-color,color,transform] duration-150",
        "focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/40 active:scale-[0.98] disabled:cursor-wait",
        primary
          ? "bg-text-primary text-surface-primary hover:bg-text-primary/90"
          : "bg-text-primary/15 text-primary hover:bg-text-primary/20"
      )}
    >
      {Icon && <Icon className="size-3.5 shrink-0" aria-hidden="true" />}
      <span
        className={action.iconOnly ? "sr-only" : "truncate"}
        aria-live={action.feedback ? "polite" : undefined}
      >
        {label}
      </span>
    </button>
  );
}

function ToastCardDescription({ text, hotkey }: { text: string; hotkey?: string }) {
  const start = hotkey ? text.indexOf(hotkey) : -1;
  if (!hotkey || start < 0) return text;
  return (
    <>
      {text.slice(0, start)}
      <span
        dir="ltr"
        role="img"
        aria-label={hotkey}
        className="inline-flex items-center gap-1 whitespace-nowrap align-baseline"
      >
        {hotkey.split("+").map((key, index) => (
          <span
            key={`${key}-${index}`}
            aria-hidden="true"
            className="inline-flex items-center gap-1"
          >
            {index > 0 && <span className="text-xs">+</span>}
            <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-default bg-surface-tertiary px-1 font-sans text-[11px] font-medium text-primary shadow-sm">
              {key === "Cmd" ? "⌘" : key}
            </kbd>
          </span>
        ))}
      </span>
      {text.slice(start + hotkey.length)}
    </>
  );
}

/** The one toast surface: title, description, actions, a close button and a progress edge. */
export function ToastCard({
  title,
  description,
  descriptionHotkey,
  children,
  actions,
  onAction,
  onActionPendingChange,
  onDismiss,
  progressDuration = 0,
  progressPaused = false,
  ready = true,
  role = "alert",
  tone,
  ref,
}: ToastCardProps) {
  const { t } = useTranslation();
  const hasSecondaryAction = actions.length > 1;
  const StatusIcon = tone === "success" ? CheckCircle2 : tone === "error" ? AlertCircle : null;

  const text = (
    <div className="flex min-w-0 grow basis-64 items-start">
      {StatusIcon && (
        <StatusIcon
          className={cn(
            "ms-2 mt-1 size-4.5 shrink-0",
            tone === "success" ? "text-green-solid" : "text-red-solid"
          )}
          aria-hidden="true"
        />
      )}
      <div className="min-w-0 flex-1 break-words px-2 py-1">
        {title && <p className="text-sm font-normal leading-snug text-primary">{title}</p>}
        {description && (
          <p
            className={cn(
              "whitespace-pre-wrap text-[13px] leading-snug text-secondary",
              title && "mt-1"
            )}
          >
            <ToastCardDescription text={description} hotkey={descriptionHotkey} />
          </p>
        )}
        {children}
      </div>
    </div>
  );

  const renderAction = (action: ToastActionConfig, index: number) => (
    <ToastCardAction
      key={`${action.label}-${index}`}
      action={action}
      primary={index === 0 && !action.iconOnly}
      onAction={onAction}
      onPendingChange={onActionPendingChange}
    />
  );

  // Up to two labelled actions share one row with the icon-only ones after them.
  const labelledActions = actions.filter((action) => !action.iconOnly);
  const iconActions = actions.filter((action) => action.iconOnly);
  const singleRow = labelledActions.length <= 2;
  const rowActions = singleRow ? [...labelledActions, ...iconActions] : actions;

  return (
    <div
      className={cn(
        "group relative w-full transition-[opacity,transform] duration-200 ease-out",
        ready ? "translate-y-0 opacity-100" : "pointer-events-none translate-y-1 opacity-0"
      )}
    >
      <section
        ref={ref}
        role={role}
        aria-live={role === "alert" ? "assertive" : "polite"}
        data-action-count={actions.length}
        className="relative max-h-[calc(100vh-1.5rem)] w-full overflow-y-auto rounded-2xl border border-default/50 bg-surface-primary shadow-[var(--shadow-modal)]"
      >
        {progressDuration > 0 && (
          // Inset by the card's corner radius, so the timer runs along the straight edge only.
          <div className="pointer-events-none absolute inset-x-4 top-0 z-10" aria-hidden="true">
            <div
              className="h-0.5 rounded-full bg-text-primary"
              style={{
                animation: `toast-progress ${progressDuration}ms linear forwards`,
                animationPlayState: progressPaused ? "paused" : "running",
              }}
            />
          </div>
        )}
        {hasSecondaryAction ? (
          <div className="px-2 py-3">
            {text}
            <div
              className={cn("mt-3 grid gap-2", !singleRow && "grid-cols-2")}
              style={
                singleRow
                  ? {
                      gridTemplateColumns: [
                        ...labelledActions.map(() => "minmax(0, 1fr)"),
                        ...iconActions.map(() => "2rem"),
                      ].join(" "),
                    }
                  : undefined
              }
            >
              {rowActions.map(renderAction)}
            </div>
          </div>
        ) : (
          // A wide action drops under the text rather than squeezing it below basis-64.
          <div className="flex flex-wrap items-center justify-end gap-2 px-2 py-3">
            {text}
            {actions.slice(0, 1).map(renderAction)}
          </div>
        )}
      </section>
      {onDismiss && (
        // Outside the section, whose scrolling would clip a button on its corner.
        <button
          type="button"
          onClick={onDismiss}
          aria-label={t("common.close")}
          className="absolute -start-2 -top-2 z-20 flex size-6 items-center justify-center rounded-full border border-default/60 bg-surface-primary text-secondary opacity-0 shadow-sm transition-opacity duration-150 hover:text-primary focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40 group-hover:opacity-100"
        >
          <X className="size-3" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
