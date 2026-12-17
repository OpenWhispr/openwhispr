import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { Pencil, Trash2 } from "../icons";
import { Input } from "../ui/input";
import { Tooltip } from "../ui/tooltip";
import { cn } from "../lib/utils";
import type { DictionaryRow } from "./dictionaryViewModel";
import { RowCheckbox } from "./RowCheckbox";

const ROW_HEIGHT = 38;
// Shorter lists render every row: virtualizing them saves nothing.
export const VIRTUALIZE_AFTER_ROWS = 200;
// Each hover action is 24px, with 2px between them and 8px to the row's edge.
const actionsWidth = (count: number): string => `${count * 26 + 6}px`;

// Latin layouts type "a" wherever their A key sits (AZERTY puts it on KeyQ);
// Cyrillic, Arabic and other layouts type their own letter there, so for them
// the physical key decides. A Latin letter on KeyA (AZERTY's Q) is never ⌘A.
function isSelectAllKey(event: KeyboardEvent<HTMLElement>): boolean {
  const key = event.key.toLowerCase();
  return key === "a" || (event.code === "KeyA" && !/^[a-z]$/.test(key));
}

export interface WordListSelection {
  isSelected: (key: string) => boolean;
  // Anything selected: every row shows its checkbox and the hover actions step aside.
  active: boolean;
  // extend is a Shift-click, which ticks the range from the last ticked row.
  onToggle: (row: DictionaryRow, extend: boolean) => void;
  onSelectAll: () => void;
  onClear: () => void;
}

interface DictionaryWordListProps {
  rows: DictionaryRow[];
  // Returns why the rename was refused, to show beside the open editor, or null to close it.
  onEdit: (row: DictionaryRow, word: string) => string | null;
  onDelete: (row: DictionaryRow) => void;
  selection?: WordListSelection;
  // The page's scroller, which a long list is virtualized against.
  getScrollElement?: () => HTMLElement | null;
}

// The row an action was taken on. Once it leaves the list (or its editor
// closes), focus lands nearby rather than on the page, so ⌘A keeps working.
interface PendingFocus {
  key: string;
  index: number;
  // A rename gets a new key; focus follows the new spelling.
  renamedTo?: string;
}

interface RowAction {
  // The tooltip stays short; the accessible name says which word it acts on.
  label: string;
  ariaLabel: string;
  icon: ReactNode;
  onClick: () => void;
}

function RowActionButton({ action }: { action: RowAction }): ReactElement {
  return (
    <Tooltip content={action.label}>
      <button
        type="button"
        aria-label={action.ariaLabel}
        onClick={action.onClick}
        className="grid size-6 place-items-center rounded-[5px] text-primary/55 transition-colors hover:bg-text-primary/6 hover:text-primary/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/20"
      >
        {action.icon}
      </button>
    </Tooltip>
  );
}

function RowEditor({
  row,
  onCommit,
  onCancel,
}: {
  row: DictionaryRow;
  onCommit: (word: string) => string | null;
  onCancel: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const errorId = useId();
  const [value, setValue] = useState(row.word);
  const [error, setError] = useState<string | null>(null);

  // Enter keeps the focus here, so a refusal stays on screen; leaving the
  // field drops it, since the word can't be saved as typed.
  const commit = (fromBlur: boolean): void => {
    const word = value.trim();
    // An empty word is never sent: the editor stays open until it has one.
    if (word === "") {
      if (fromBlur) onCancel();
      return;
    }
    const failure = onCommit(word);
    if (failure && fromBlur) {
      onCancel();
      return;
    }
    setError(failure);
  };

  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <Input
        dir="auto"
        autoFocus
        value={value}
        aria-label={t("dictionary.editWord", { word: row.word })}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        onChange={(event) => {
          setValue(event.target.value);
          setError(null);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit(false);
          if (event.key === "Escape") onCancel();
        }}
        onBlur={() => commit(true)}
        className="h-7 min-w-0 flex-1 rounded-md text-xs"
      />
      {error && (
        <span id={errorId} className="shrink-0 text-[11px] text-red">
          {error}
        </span>
      )}
    </div>
  );
}

export function DictionaryWordList({
  rows,
  onEdit,
  onDelete,
  selection,
  getScrollElement,
}: DictionaryWordListProps): ReactElement {
  const { t } = useTranslation();
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const rowElements = useRef(new Map<string, HTMLLIElement>());
  const pendingFocus = useRef<PendingFocus | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const virtualized = rows.length > VIRTUALIZE_AFTER_ROWS && getScrollElement !== undefined;

  // The row being edited and the row holding focus stay rendered when they
  // scroll out of view, so neither the typed text nor the focus is lost.
  const pinned = [editingKey, focusedKey]
    .map((key) => (key === null ? -1 : rows.findIndex((row) => row.key === key)))
    .filter((index) => index >= 0)
    .join(",");
  const rangeExtractor = useCallback(
    (range: Range): number[] => {
      const indexes = new Set(defaultRangeExtractor(range));
      for (const index of pinned ? pinned.split(",") : []) indexes.add(Number(index));
      return [...indexes].sort((left, right) => left - right);
    },
    [pinned]
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => getScrollElement?.() ?? null,
    estimateSize: () => ROW_HEIGHT,
    getItemKey: (index) => rows[index].key,
    overscan: 12,
    scrollMargin,
    rangeExtractor,
    enabled: virtualized,
  });

  // Where the list starts inside the page's scroller, which moves as the
  // fields above it open and close.
  const measureScrollMargin = useCallback((): void => {
    const list = listRef.current;
    const scroller = getScrollElement?.();
    if (!list || !scroller || typeof list.getBoundingClientRect !== "function") return;
    const margin =
      list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    setScrollMargin((previous) => (Math.abs(previous - margin) < 0.5 ? previous : margin));
  }, [getScrollElement]);

  // Measured once the list virtualizes, then whenever the page's content
  // resizes (a field above opening or closing), never on a scroll.
  useLayoutEffect(() => {
    const scroller = getScrollElement?.();
    if (!virtualized || !scroller) return;
    measureScrollMargin();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measureScrollMargin);
    observer.observe(scroller.firstElementChild ?? scroller);
    return () => observer.disconnect();
  }, [virtualized, getScrollElement, measureScrollMargin]);

  // A delete or rename waits for the row to leave the list. Focus the user
  // moved elsewhere meanwhile stays where they put it.
  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (!pending || editingKey === pending.key) return;
    const active = document.activeElement;
    const focusLost = !active || !document.body.contains(active);
    const focusRow = (row: DictionaryRow | undefined): void => {
      const element = row ? rowElements.current.get(row.key) : undefined;
      (element?.querySelector("button") ?? listRef.current)?.focus();
    };
    const index = rows.findIndex((row) => row.key === pending.key);
    if (index >= 0) {
      if (!focusLost) return;
      // A closed editor leaves the row in place; a rename's row leaves once the
      // dictionary saves, so focus keeps following it until then.
      focusRow(rows[index]);
      if (pending.renamedTo === undefined) pendingFocus.current = null;
      return;
    }
    pendingFocus.current = null;
    if (!focusLost) return;
    const renamed = rows.find((row) => row.word === pending.renamedTo);
    focusRow(renamed ?? rows[Math.min(pending.index, rows.length - 1)]);
  }, [rows, editingKey]);

  const focusNearAfter = (row: DictionaryRow, renamedTo?: string): void => {
    pendingFocus.current = {
      key: row.key,
      index: rows.findIndex((candidate) => candidate.key === row.key),
      renamedTo,
    };
  };

  // Only while the list itself has focus: the add field and the row editor keep
  // ⌘A for their text. preventDefault also keeps Edit → Select All from
  // selecting the page's text.
  const handleKeyDown = (event: KeyboardEvent<HTMLUListElement>): void => {
    const target = event.target as HTMLElement;
    if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") return;
    if ((event.metaKey || event.ctrlKey) && isSelectAllKey(event)) {
      event.preventDefault();
      selection?.onSelectAll();
    } else if (event.key === "Escape" && selection?.active) {
      event.preventDefault();
      selection.onClear();
    }
  };

  const handleBlur = (event: FocusEvent<HTMLUListElement>): void => {
    const next = event.relatedTarget as Node | null;
    if (!next || !event.currentTarget.contains(next)) setFocusedKey(null);
  };

  const actionsFor = (row: DictionaryRow): RowAction[] => [
    {
      label: t("dictionary.shared.actions.edit"),
      ariaLabel: t("dictionary.editWord", { word: row.word }),
      icon: <Pencil size={13} />,
      onClick: () => setEditingKey(row.key),
    },
    {
      label: t("dictionary.shared.actions.delete"),
      ariaLabel: t("dictionary.shared.actions.deleteWord", { word: row.word }),
      icon: <Trash2 size={13} />,
      onClick: () => {
        focusNearAfter(row);
        onDelete(row);
      },
    },
  ];

  const renderRow = (row: DictionaryRow, index: number, style?: CSSProperties): ReactElement => {
    const editing = editingKey === row.key;
    const selected = selection?.isSelected(row.key) ?? false;
    const showActions = !selection?.active;
    const actions = showActions ? actionsFor(row) : [];
    return (
      <li
        key={row.key}
        ref={(element) => {
          if (element) rowElements.current.set(row.key, element);
          else rowElements.current.delete(row.key);
        }}
        data-word={row.word}
        aria-setsize={virtualized ? rows.length : undefined}
        aria-posinset={virtualized ? index + 1 : undefined}
        onFocus={() => setFocusedKey(row.key)}
        style={
          showActions
            ? ({ ...style, "--row-actions-width": actionsWidth(actions.length) } as CSSProperties)
            : style
        }
        className={cn(
          "group relative -mx-2 flex h-[38px] items-center gap-2 rounded-md px-2",
          index < rows.length - 1 && "border-b border-text-primary/4",
          virtualized && "absolute inset-x-0 top-0",
          selected ? "bg-brand-solid/8 dark:bg-brand-solid/12" : "hover:bg-text-primary/[0.025]"
        )}
      >
        {selection && (
          // A fixed column, so ticking the first row shifts nothing.
          <RowCheckbox
            checked={selected}
            label={t("dictionary.shared.selection.selectWord", { word: row.word })}
            onToggle={(event) => selection.onToggle(row, event.shiftKey)}
            className={cn(
              "size-5 shrink-0 justify-center transition-opacity duration-150",
              selection.active
                ? "opacity-100"
                : "opacity-0 focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100"
            )}
          />
        )}
        {editing ? (
          <RowEditor
            row={row}
            onCancel={() => setEditingKey(null)}
            onCommit={(word) => {
              const failure = onEdit(row, word);
              if (!failure) {
                focusNearAfter(row, word);
                setEditingKey(null);
              }
              return failure;
            }}
          />
        ) : (
          <>
            <span
              dir="auto"
              className={cn(
                "min-w-0 flex-1 truncate text-xs text-primary/75",
                // The hover actions sit over the row's end; the word stops short of them.
                showActions &&
                  "group-focus-within:pe-[var(--row-actions-width)] group-hover:pe-[var(--row-actions-width)]"
              )}
            >
              {row.word}
            </span>
            {showActions && (
              <div className="absolute end-2 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100">
                {actions.map((action) => (
                  <RowActionButton key={action.label} action={action} />
                ))}
              </div>
            )}
          </>
        )}
      </li>
    );
  };

  return (
    // Focusable so a click on a row gives the list focus for ⌘A.
    <ul
      ref={listRef}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
      className={cn("outline-none", virtualized && "relative")}
      style={virtualized ? { height: virtualizer.getTotalSize() } : undefined}
    >
      {virtualized
        ? virtualizer.getVirtualItems().map((item) =>
            renderRow(rows[item.index], item.index, {
              transform: `translateY(${item.start - scrollMargin}px)`,
            })
          )
        : rows.map((row, index) => renderRow(row, index))}
    </ul>
  );
}
