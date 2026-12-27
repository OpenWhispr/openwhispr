import { useEffect, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpDown, Check, Plus, Search, X } from "../icons";
import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { Input } from "../ui/input";
import { Tooltip } from "../ui/tooltip";
import { cn } from "../lib/utils";

export type SnippetSortKey = "created" | "trigger" | "replacement";

const SNIPPET_SORT_LABEL_KEYS: Record<SnippetSortKey, string> = {
  created: "dictionary.snippets.sort.created",
  trigger: "dictionary.snippets.sort.triggerAz",
  replacement: "dictionary.snippets.sort.replacementAz",
};

const SORT_KEYS = Object.keys(SNIPPET_SORT_LABEL_KEYS) as SnippetSortKey[];

interface SnippetsToolbarProps {
  search: string;
  onSearchChange: (search: string) => void;
  sort: SnippetSortKey;
  onSortChange: (sort: SnippetSortKey) => void;
  onNewSnippet: () => void;
}

const ICON_BUTTON_CLASS =
  "grid size-[26px] place-items-center rounded-md text-primary/50 transition-colors hover:bg-surface-secondary hover:text-primary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/20";

export function SnippetsToolbar({
  search,
  onSearchChange,
  sort,
  onSortChange,
  onNewSnippet,
}: SnippetsToolbarProps): ReactElement {
  const { t } = useTranslation();
  const [searchOpen, setSearchOpen] = useState(search !== "");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  const closeSearch = (): void => {
    setSearchOpen(false);
    onSearchChange("");
    searchButtonRef.current?.focus();
  };

  return (
    <div className="flex min-w-0 items-center justify-end gap-2">
      <div
        className={cn(
          "relative flex h-7 shrink-0 items-center rounded-md border transition-[width,border-color,background-color] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
          searchOpen
            ? "w-36 border-default/70 bg-surface-primary focus-within:border-brand-solid focus-within:ring-2 focus-within:ring-brand-solid/10 dark:bg-surface-secondary @[640px]/snippets:w-44"
            : "w-7 border-transparent"
        )}
      >
        <Tooltip content={t("dictionary.snippets.search")}>
          <button
            ref={searchButtonRef}
            type="button"
            aria-label={t("dictionary.snippets.search")}
            aria-expanded={searchOpen}
            onClick={() => {
              setSearchOpen(true);
              searchInputRef.current?.focus();
            }}
            className={ICON_BUTTON_CLASS}
          >
            <Search size={14} />
          </button>
        </Tooltip>
        <div
          inert={!searchOpen}
          className={cn(
            "absolute inset-y-0 start-6 end-0 transition-opacity duration-100 motion-reduce:transition-none",
            searchOpen ? "visible opacity-100" : "invisible opacity-0"
          )}
        >
          <Input
            ref={searchInputRef}
            dir="auto"
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") closeSearch();
            }}
            placeholder={t("dictionary.snippets.searchPlaceholder")}
            aria-label={t("dictionary.snippets.search")}
            className="input-inline h-[26px] w-full rounded-md border-0 bg-transparent py-0 ps-0 pe-6 text-xs hover:border-0 focus-visible:border-0 focus-visible:ring-0"
          />
          <button
            type="button"
            onClick={closeSearch}
            aria-label={t("dictionary.shared.toolbar.closeSearch")}
            className="absolute end-1.5 top-1/2 -translate-y-1/2 text-primary/40 hover:text-primary/70"
          >
            <X size={11} />
          </button>
        </div>
      </div>

      <DropdownMenu>
        <Tooltip content={t("dictionary.snippets.sort.label")}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t("dictionary.snippets.sort.label")}
              className={ICON_BUTTON_CLASS}
            >
              <ArrowUpDown size={14} />
            </button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent
          align="end"
          aria-label={t("dictionary.snippets.sort.label")}
          className="min-w-40 rounded-lg p-1"
        >
          {SORT_KEYS.map((key) => {
            const selected = key === sort;
            return (
              <DropdownMenuItem
                key={key}
                role="menuitemradio"
                aria-checked={selected}
                onSelect={() => onSortChange(key)}
                className="gap-2 rounded-md px-2 py-1.5 text-xs"
              >
                <span className="flex-1">{t(SNIPPET_SORT_LABEL_KEYS[key])}</span>
                {selected && <Check size={12} aria-hidden="true" className="text-brand-solid" />}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>

      <Button size="sm" onClick={onNewSnippet} className="h-8 gap-1.5 px-3.5 text-xs">
        <Plus size={14} />
        {t("dictionary.snippets.new")}
      </Button>
    </div>
  );
}
