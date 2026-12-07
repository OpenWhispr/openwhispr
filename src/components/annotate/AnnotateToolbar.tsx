import { useRef, type CSSProperties, type KeyboardEvent, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUp, Check, Pencil, Square, Trash2, Undo2, X, type IconComponent } from "../icons";
import { cn } from "../lib/utils";
import { getCachedPlatform } from "../../utils/platform";
import {
  ANNOTATE_COLORS,
  ANNOTATE_TOOL_OPTIONS,
  ANNOTATE_WIDTH_OPTIONS,
  ANNOTATE_WIDTHS,
  annotateWidthPx,
  type AnnotateColorId,
  type AnnotateTool,
  type AnnotateWidth,
} from "./annotatePalette.ts";

const TOOL_ICONS: Readonly<Record<AnnotateTool, ReactElement>> = {
  pen: <Pencil aria-hidden="true" />,
  rect: <Square aria-hidden="true" />,
  // Pointing up and to the right, the way an arrow is usually drawn.
  arrow: <ArrowUp aria-hidden="true" className="rotate-45" />,
};

const BUTTON_CLASS =
  "relative inline-flex size-8 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-foreground/10 disabled:pointer-events-none disabled:opacity-40 outline-none focus-visible:ring-2 focus-visible:ring-ring/60 [&_svg]:size-4 [&_svg]:pointer-events-none";

const PRESSED_CLASS = "aria-pressed:bg-primary/15 aria-pressed:text-primary";

function Divider() {
  return <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-border" />;
}

interface ActionButtonProps {
  label: string;
  icon: IconComponent;
  onClick: () => void;
  disabled?: boolean;
  iconClassName?: string;
  className?: string;
  /** aria-keyshortcuts value, e.g. "Control+Z". */
  shortcut?: string;
  /** The shortcut as shown in the title, e.g. "Ctrl+Z". */
  shortcutLabel?: string;
}

function ActionButton({
  label,
  icon: Icon,
  onClick,
  disabled,
  iconClassName,
  className,
  shortcut,
  shortcutLabel,
}: ActionButtonProps) {
  return (
    <button
      type="button"
      className={cn(BUTTON_CLASS, className)}
      aria-label={label}
      aria-keyshortcuts={shortcut}
      title={shortcutLabel ? `${label} (${shortcutLabel})` : label}
      onClick={onClick}
      disabled={disabled}
    >
      <Icon aria-hidden="true" className={iconClassName} />
    </button>
  );
}

interface AnnotateToolbarProps {
  tool: AnnotateTool;
  color: AnnotateColorId;
  width: AnnotateWidth;
  canUndo: boolean;
  canRedo: boolean;
  canClear: boolean;
  /** Finishing or delivering: drawing is over, only Cancel still answers. */
  disabled: boolean;
  /** The annotate hotkey's label, for the "press it again" hint; empty hides it. */
  hotkeyLabel: string;
  onTool: (tool: AnnotateTool) => void;
  onColor: (color: AnnotateColorId) => void;
  onWidth: (width: AnnotateWidth) => void;
  onUndo: () => void;
  onRedo: () => void;
  onClear: () => void;
  onCancel: () => void;
  onDone: () => void;
}

export default function AnnotateToolbar({
  tool,
  color,
  width,
  canUndo,
  canRedo,
  canClear,
  disabled,
  hotkeyLabel,
  onTool,
  onColor,
  onWidth,
  onUndo,
  onRedo,
  onClear,
  onCancel,
  onDone,
}: AnnotateToolbarProps): ReactElement {
  const { t } = useTranslation();
  const widthRefs = useRef<Partial<Record<AnnotateWidth, HTMLButtonElement | null>>>({});
  // The same keys annotateShortcuts.ts resolves: Cmd on macOS, Ctrl elsewhere.
  const isMac = getCachedPlatform() === "darwin";
  const mod = isMac ? "Meta" : "Control";
  const modLabel = isMac ? "Cmd" : "Ctrl";
  const redoShortcut = isMac ? "Meta+Shift+Z" : "Control+Shift+Z Control+Y";

  // Arrow keys move the width choice, as in any radio group.
  const handleWidthKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const forward = ["ArrowRight", "ArrowDown"].includes(event.key);
    const backward = ["ArrowLeft", "ArrowUp"].includes(event.key);
    if (!forward && !backward) return;
    event.preventDefault();
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    const horizontal = event.key === "ArrowRight" || event.key === "ArrowLeft";
    const step = (forward ? 1 : -1) * (rtl && horizontal ? -1 : 1);
    const index = ANNOTATE_WIDTHS.indexOf(width);
    const next = ANNOTATE_WIDTHS[(index + step + ANNOTATE_WIDTHS.length) % ANNOTATE_WIDTHS.length];
    onWidth(next);
    widthRefs.current[next]?.focus();
  };

  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-10 flex flex-col items-center gap-1.5 px-3">
      <div
        role="toolbar"
        aria-label={t("annotate.toolbar.label")}
        className="annotate-toolbar pointer-events-auto flex max-w-full flex-wrap items-center gap-0.5 rounded-xl p-1"
      >
        {ANNOTATE_TOOL_OPTIONS.map((option) => (
          <button
            key={option.id}
            type="button"
            className={cn(BUTTON_CLASS, PRESSED_CLASS)}
            aria-pressed={tool === option.id}
            aria-label={t(option.messageKey)}
            aria-keyshortcuts={option.shortcut}
            title={`${t(option.messageKey)} (${option.shortcut})`}
            onClick={() => onTool(option.id)}
            disabled={disabled}
          >
            {TOOL_ICONS[option.id]}
            <kbd aria-hidden="true" className="absolute bottom-0.5 end-0.5">
              {option.shortcut}
            </kbd>
          </button>
        ))}

        <Divider />

        <div role="group" aria-label={t("annotate.colors.label")} className="flex items-center">
          {ANNOTATE_COLORS.map((option) => (
            <button
              key={option.id}
              type="button"
              className={cn(BUTTON_CLASS, PRESSED_CLASS)}
              aria-pressed={color === option.id}
              aria-label={t(option.messageKey)}
              aria-keyshortcuts={option.shortcut}
              title={`${t(option.messageKey)} (${option.shortcut})`}
              onClick={() => onColor(option.id)}
              disabled={disabled}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "annotate-swatch block size-4 rounded-full",
                  color === option.id && "ring-2 ring-primary ring-offset-1 ring-offset-popover"
                )}
                style={{ "--annotate-swatch": option.hex } as CSSProperties}
              />
            </button>
          ))}
        </div>

        <Divider />

        <div
          role="radiogroup"
          aria-label={t("annotate.width.label")}
          aria-keyshortcuts="W"
          className="flex items-center"
          onKeyDown={handleWidthKeyDown}
        >
          {ANNOTATE_WIDTH_OPTIONS.map((option) => {
            const checked = width === option.id;
            return (
              <button
                key={option.id}
                ref={(element) => {
                  widthRefs.current[option.id] = element;
                }}
                type="button"
                role="radio"
                aria-checked={checked}
                tabIndex={checked ? 0 : -1}
                className={cn(BUTTON_CLASS, "aria-checked:bg-primary/15 aria-checked:text-primary")}
                aria-label={t(option.messageKey)}
                title={`${t(option.messageKey)} (W)`}
                onClick={() => onWidth(option.id)}
                disabled={disabled}
              >
                <span
                  aria-hidden="true"
                  className="block w-4 rounded-full bg-current"
                  style={{ height: annotateWidthPx(option.id) / 2 + 1 }}
                />
              </button>
            );
          })}
        </div>

        <Divider />

        <ActionButton
          label={t("annotate.actions.undo")}
          icon={Undo2}
          onClick={onUndo}
          disabled={disabled || !canUndo}
          iconClassName="rtl:-scale-x-100"
          shortcut={`${mod}+Z`}
          shortcutLabel={`${modLabel}+Z`}
        />
        <ActionButton
          label={t("annotate.actions.redo")}
          icon={Undo2}
          onClick={onRedo}
          disabled={disabled || !canRedo}
          iconClassName="-scale-x-100 rtl:scale-x-100"
          shortcut={redoShortcut}
          shortcutLabel={`${modLabel}+Shift+Z`}
        />
        <ActionButton
          label={t("annotate.actions.clear")}
          icon={Trash2}
          onClick={onClear}
          disabled={disabled || !canClear}
          shortcut="Delete"
          shortcutLabel="Delete"
        />

        <Divider />

        <ActionButton label={t("annotate.actions.cancel")} icon={X} onClick={onCancel} />
        <button
          type="button"
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-[filter] hover:brightness-110 disabled:pointer-events-none disabled:opacity-50 outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-1 focus-visible:ring-offset-popover [&_svg]:size-3.5"
          onClick={onDone}
          disabled={disabled}
        >
          <Check aria-hidden="true" />
          {t("annotate.actions.done")}
        </button>
      </div>

      <p className="annotate-toolbar pointer-events-auto rounded-md px-2 py-0.5 text-[11px] leading-4 text-muted-foreground">
        {t("annotate.hints.keys")}
        {hotkeyLabel && (
          <>
            {" · "}
            <span dir="auto">{t("annotate.hints.hotkey", { key: hotkeyLabel })}</span>
          </>
        )}
      </p>
    </div>
  );
}
