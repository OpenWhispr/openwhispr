import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Calendar,
  ChevronDown,
  ClipboardCheck,
  Clock,
  Eye,
  Gift,
  Globe,
  Link,
  Loader2,
  Mail,
  Maximize,
  Mic,
  Minimize,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Upload,
  User,
  X,
  type IconComponent,
} from "./icons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import ImportPreviewDialog from "./import/ImportPreviewDialog";
import { useCompetitorImport } from "./import/useCompetitorImport";
import { getCachedPlatform } from "../utils/platform";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "./ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import { Button } from "./ui/button";
import { PAGE_CONTENT_WIDTH_CLASS } from "./ui/pageWidth";
import { cn } from "./lib/utils";
import GuidedTapBeacon from "./finishSetup/GuidedTapBeacon";
import { CARD_SURFACE_CLASS } from "./ui/surfaces";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Textarea } from "./ui/textarea";
import { useSettingsStore } from "../stores/settingsStore";
import { useAuth } from "../hooks/useAuth";
import { useListsOwnerRevision } from "../hooks/useListsOwnerRevision";
import {
  SNIPPET_PICKER_VARIABLES,
  findTemplateVariables,
  resolveSnippetVariables,
  snippetLocale,
  type Snippet,
  type SnippetVariableCategory,
  type SnippetVariableContext,
  type SnippetVariableName,
} from "../utils/snippets";
import DictionaryEmptyIllustration from "./DictionaryEmptyIllustration";
import { SnippetsToolbar, type SnippetSortKey } from "./dictionary/SnippetsToolbar";

const VARIABLE_ICONS: Record<SnippetVariableName, IconComponent> = {
  clipboard: ClipboardCheck,
  date: Calendar,
  date_iso: Calendar,
  date_long: Calendar,
  time: Clock,
  datetime: Clock,
  weekday: Calendar,
  timezone: Globe,
  name: User,
  first_name: User,
  email: Mail,
  locale: Globe,
};

const CATEGORY_ORDER: readonly SnippetVariableCategory[] = ["context", "datetime", "profile"];

function useSnippetPreviewContext(active: boolean): SnippetVariableContext {
  const { i18n } = useTranslation();
  const { user } = useAuth();
  const [clipboard, setClipboard] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void Promise.resolve(window.electronAPI?.readClipboard?.())
      .then((text) => {
        if (!cancelled && typeof text === "string") setClipboard(text);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [active]);

  return useMemo(
    () => ({
      locale: snippetLocale(i18n.language),
      clipboard,
      userName: typeof user?.name === "string" && user.name.trim() ? user.name : undefined,
      userEmail: typeof user?.email === "string" && user.email.trim() ? user.email : undefined,
    }),
    [i18n.language, clipboard, user?.name, user?.email]
  );
}

function formatPreviewSample(
  name: SnippetVariableName,
  context: SnippetVariableContext,
  t: (key: string) => string
): { text: string; muted: boolean } {
  const token = `{{${name}}}`;
  const resolved = resolveSnippetVariables(token, context);
  if (name === "clipboard") {
    const trimmed = (context.clipboard ?? "").replace(/\s+/g, " ").trim();
    if (!trimmed) return { text: t("dictionary.snippets.variables.emptyClipboard"), muted: true };
    return { text: trimmed.length > 30 ? `${trimmed.slice(0, 29)}…` : trimmed, muted: false };
  }
  if (resolved === token) {
    return { text: t("dictionary.snippets.variables.signInToFill"), muted: true };
  }
  return { text: resolved, muted: false };
}

function typedSlashTrigger(value: string, selectionStart: number | null): boolean {
  return (
    selectionStart != null &&
    selectionStart > 0 &&
    value[selectionStart - 1] === "/" &&
    (selectionStart === 1 || /\s/.test(value[selectionStart - 2]))
  );
}

interface SnippetVariablePickerProps {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (value: string) => void;
  context: SnippetVariableContext;
  popoverOpen?: boolean;
  onPopoverOpenChange?: (open: boolean) => void;
}

function SnippetVariablePicker({
  textareaRef,
  value,
  onChange,
  context,
  popoverOpen,
  onPopoverOpenChange,
}: SnippetVariablePickerProps): React.ReactElement {
  const { t } = useTranslation();
  const [internalOpen, setInternalOpen] = useState(false);
  const [search, setSearch] = useState("");
  const insertedOnCloseRef = useRef(false);
  const open = popoverOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
    if (next) insertedOnCloseRef.current = false;
    if (onPopoverOpenChange) onPopoverOpenChange(next);
    else setInternalOpen(next);
    if (!next) setSearch("");
  };

  const insert = (name: SnippetVariableName): void => {
    const token = `{{${name}}}`;
    const textarea = textareaRef.current;
    const start = textarea?.selectionStart ?? value.length;
    const end = textarea?.selectionEnd ?? value.length;
    // If opened via trailing "/" command, replace that slash with the variable token.
    const replaceSlash =
      open &&
      start === end &&
      start > 0 &&
      value[start - 1] === "/" &&
      (start === 1 || /\s/.test(value[start - 2]));
    const insertStart = replaceSlash ? start - 1 : start;
    onChange(value.slice(0, insertStart) + token + value.slice(end));
    const caret = insertStart + token.length;
    insertedOnCloseRef.current = true;
    setOpen(false);
    requestAnimationFrame(() => {
      textarea?.focus();
      textarea?.setSelectionRange(caret, caret);
    });
  };

  const query = search.trim().toLowerCase();
  const grouped = useMemo(() => {
    return CATEGORY_ORDER.map((category) => {
      const items = SNIPPET_PICKER_VARIABLES.filter((entry) => {
        if (entry.category !== category) return false;
        if (!query) return true;
        const label = t(`dictionary.snippets.variables.items.${entry.name}`).toLowerCase();
        return label.includes(query) || entry.name.includes(query);
      });
      return { category, items };
    }).filter((group) => group.items.length > 0);
  }, [query, t]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t("dictionary.snippets.variables.insertButton")}
          className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-default/80 bg-surface-primary px-2.5 text-xs font-medium text-primary/85 transition-colors hover:border-brand-solid/50 hover:text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand-solid/50"
        >
          <Plus size={12} className="text-brand-solid" />
          <span>{t("dictionary.snippets.variables.buttonLabel")}</span>
          <ChevronDown size={11} className="text-secondary" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="top"
        onCloseAutoFocus={(event) => {
          if (!insertedOnCloseRef.current) return;
          insertedOnCloseRef.current = false;
          event.preventDefault();
        }}
        className="flex max-h-[var(--radix-popover-content-available-height)] w-72 flex-col overflow-hidden rounded-xl border border-default/80 bg-surface-primary p-0 shadow-lg sm:w-80"
      >
        <div className="shrink-0 border-b border-default/60 p-2">
          <div className="relative">
            <Search
              size={12}
              className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-secondary/70"
            />
            <Input
              dir="auto"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("dictionary.snippets.variables.searchPlaceholder")}
              className="h-8 ps-7 text-xs"
            />
          </div>
        </div>
        <div
          // The dialog's scroll lock cancels wheel and touchmove events outside the dialog, and
          // this popover portals to document.body; stop them here so the list scrolls.
          onWheel={(e) => e.stopPropagation()}
          onTouchMove={(e) => e.stopPropagation()}
          className="min-h-0 max-h-64 overflow-y-auto overscroll-contain p-1.5"
        >
          {grouped.length === 0 ? (
            <p className="py-5 text-center text-xs text-secondary">
              {t("dictionary.snippets.variables.noResults")}
            </p>
          ) : (
            grouped.map(({ category, items }) => (
              <div key={category} className="mb-1.5 last:mb-0">
                <div className="px-2 py-1 text-[11px] font-medium text-secondary/75">
                  {t(`dictionary.snippets.variables.categories.${category}`)}
                </div>
                {items.map(({ name }) => {
                  const Icon = VARIABLE_ICONS[name];
                  const sample = formatPreviewSample(name, context, t);
                  return (
                    <button
                      key={name}
                      type="button"
                      data-snippet-variable={name}
                      onClick={() => insert(name)}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-start text-xs transition-colors hover:bg-surface-secondary/70 focus-visible:bg-surface-secondary/70 focus-visible:outline-none"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Icon size={13} className="shrink-0 text-secondary" />
                        <span className="truncate font-medium text-primary">
                          {t(`dictionary.snippets.variables.items.${name}`)}
                        </span>
                      </span>
                      <span
                        dir="auto"
                        className={cn(
                          "max-w-[132px] truncate text-[11px]",
                          sample.muted ? "italic text-secondary/60" : "font-mono text-secondary"
                        )}
                      >
                        {sample.text}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface SnippetPreset {
  id: string;
  label: string;
  trigger: string;
  replacement: string;
  icon: IconComponent;
}

interface SnippetEditorDialogProps {
  open: boolean;
  snippet: Snippet | null;
  presets: readonly SnippetPreset[];
  guided?: boolean;
  onOpenChange: (open: boolean) => void;
  triggerExists: (trigger: string, except?: string) => boolean;
  onSave: (snippet: Snippet) => void;
}

const EXPANDED_STORAGE_KEY = "openwhispr:snippet-editor-expanded";

function readExpandedPreference(): boolean {
  try {
    return window.localStorage.getItem(EXPANDED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeExpandedPreference(expanded: boolean): void {
  try {
    window.localStorage.setItem(EXPANDED_STORAGE_KEY, expanded ? "1" : "0");
  } catch {
    // Ignore storage write errors (e.g. restricted environments).
  }
}

function SnippetEditorDialog({
  open,
  snippet,
  presets,
  guided = false,
  onOpenChange,
  triggerExists,
  onSave,
}: SnippetEditorDialogProps) {
  const { t } = useTranslation();
  const tabBaseId = useId();
  const writeTabId = `${tabBaseId}-write-tab`;
  const previewTabId = `${tabBaseId}-preview-tab`;
  const writePanelId = `${tabBaseId}-write-panel`;
  const previewPanelId = `${tabBaseId}-preview-panel`;
  const [trigger, setTrigger] = useState("");
  const [replacement, setReplacement] = useState("");
  const [varPickerOpen, setVarPickerOpen] = useState(false);
  const [editorTab, setEditorTab] = useState<"write" | "preview">("write");
  const [expanded, setExpanded] = useState<boolean>(readExpandedPreference);
  const replacementRef = useRef<HTMLTextAreaElement>(null);
  const previewContext = useSnippetPreviewContext(open);
  const isEditing = snippet !== null;

  useEffect(() => {
    if (open) {
      setTrigger(snippet?.trigger ?? "");
      setReplacement(snippet?.replacement ?? "");
    }
    setVarPickerOpen(false);
    setEditorTab("write");
  }, [open, snippet]);

  const referencedVariables = useMemo(() => findTemplateVariables(replacement), [replacement]);
  const hasVariables = referencedVariables.size > 0;
  const showingPreview = editorTab === "preview" && hasVariables;
  const resolvedPreview = useMemo(
    () => (showingPreview ? resolveSnippetVariables(replacement, previewContext) : ""),
    [showingPreview, replacement, previewContext]
  );

  const trimmedTrigger = trigger.trim();
  const duplicate = !!trimmedTrigger && triggerExists(trimmedTrigger, snippet?.trigger);
  const canSave = !!trimmedTrigger && !!replacement.trim() && !duplicate;
  const expandLabel = expanded
    ? t("dictionary.snippets.collapseEditor")
    : t("dictionary.snippets.expandEditor");

  function toggleExpanded() {
    const next = !expanded;
    setExpanded(next);
    writeExpandedPreference(next);
  }

  function applyPreset(preset: SnippetPreset) {
    setTrigger(preset.trigger);
    setReplacement(preset.replacement);
    setVarPickerOpen(false);
    setEditorTab("write");
    requestAnimationFrame(() => replacementRef.current?.focus());
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSave) return;
    onSave({ trigger: trimmedTrigger, replacement: replacement.trim() });
  }

  function handleDialogKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (
      e.key === "Enter" &&
      (e.metaKey || e.ctrlKey) &&
      !e.repeat &&
      !e.nativeEvent.isComposing &&
      !varPickerOpen &&
      canSave
    ) {
      e.preventDefault();
      onSave({ trigger: trimmedTrigger, replacement: replacement.trim() });
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onKeyDown={handleDialogKeyDown}
        className={cn(
          "flex w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 transition-[max-width]",
          expanded
            ? "h-[calc(100vh-3rem)] max-w-3xl"
            : "max-h-[min(82vh,calc(100vh-3rem))] max-w-xl"
        )}
      >
        <DialogHeader className="shrink-0 border-b border-default/60 px-6 pb-4 pt-5 pe-22 text-start">
          <DialogTitle className="text-base">
            {isEditing ? t("dictionary.snippets.editTitle") : t("dictionary.snippets.new")}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {t("dictionary.snippets.dialogDescription")}
          </DialogDescription>
        </DialogHeader>

        {!isEditing && presets.length > 0 && (
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-default/60 bg-surface-secondary/50 px-6 py-3">
            <span className="inline-flex items-center gap-1.5 text-xs text-secondary">
              <Sparkles size={12} className="text-secondary/80" />
              {t("dictionary.snippets.presets.label")}
            </span>
            {(() => {
              const preferredPreset =
                presets.find((item) => item.id === "referral" && !triggerExists(item.trigger)) ??
                presets.find((item) => !triggerExists(item.trigger));
              return presets.map((preset) => {
                const Icon = preset.icon;
                const alreadySaved = triggerExists(preset.trigger);
                const highlightPreset =
                  guided &&
                  !trimmedTrigger &&
                  !replacement.trim() &&
                  !alreadySaved &&
                  preferredPreset?.id === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    disabled={alreadySaved}
                    onClick={() => applyPreset(preset)}
                    className={cn(
                      "relative inline-flex items-center gap-1.5 rounded-full border bg-surface-primary px-3 py-1 text-xs font-medium text-primary/90 shadow-2xs transition-colors enabled:hover:border-brand-solid/60 enabled:hover:text-primary disabled:cursor-default disabled:opacity-45",
                      highlightPreset ? "border-brand-solid/70" : "border-default"
                    )}
                  >
                    <Icon size={12} aria-hidden="true" className="shrink-0 text-brand-solid" />
                    <span>{preset.label}</span>
                    {highlightPreset && <GuidedTapBeacon />}
                  </button>
                );
              });
            })()}
          </div>
        )}

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-5">
            <div className="shrink-0 space-y-1.5">
              <Label
                htmlFor="snippet-trigger"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-secondary"
              >
                <Mic size={12} className="text-secondary" />
                {t("dictionary.snippets.whenISay")}
              </Label>
              <Input
                dir="auto"
                id="snippet-trigger"
                autoFocus={!isEditing}
                value={trigger}
                onChange={(e) => setTrigger(e.target.value)}
                placeholder={t("dictionary.snippets.triggerPlaceholder")}
                maxLength={80}
                className="rounded-xl"
              />
              {duplicate && (
                <p className="text-xs text-red">{t("dictionary.snippets.duplicate")}</p>
              )}
            </div>

            <div className="flex flex-1 flex-col space-y-1.5">
              <div className="flex min-h-7 shrink-0 items-center justify-between gap-2">
                <Label
                  htmlFor={showingPreview ? undefined : "snippet-replacement"}
                  className="text-xs font-medium text-secondary"
                >
                  {t("dictionary.snippets.insertTextLabel")}
                </Label>
                {hasVariables && (
                  <Tabs
                    value={showingPreview ? "preview" : "write"}
                    onValueChange={(next) => setEditorTab(next === "preview" ? "preview" : "write")}
                  >
                    <TabsList
                      aria-label={t("dictionary.snippets.insertTextLabel")}
                      className="h-auto rounded-lg border border-default/70 bg-surface-secondary/50 p-0.5 text-[11px]"
                    >
                      <TabsTrigger
                        value="write"
                        id={writeTabId}
                        aria-controls={writePanelId}
                        className="h-auto px-2 py-0.5 text-[11px] data-[state=active]:shadow-2xs"
                      >
                        {t("dictionary.snippets.writeTab")}
                      </TabsTrigger>
                      <TabsTrigger
                        value="preview"
                        id={previewTabId}
                        aria-controls={previewPanelId}
                        aria-label={`${t("dictionary.snippets.previewTab")} (${t("dictionary.snippets.variablesCount", { count: referencedVariables.size })})`}
                        className="h-auto gap-1 px-2 py-0.5 text-[11px] data-[state=active]:shadow-2xs"
                      >
                        <Eye size={11} className="text-brand-solid/80" />
                        <span>{t("dictionary.snippets.previewTab")}</span>
                        <span
                          aria-hidden="true"
                          className="rounded bg-surface-secondary px-1 text-[10px] tabular-nums text-secondary"
                        >
                          {referencedVariables.size}
                        </span>
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>
                )}
              </div>

              <div className="flex min-h-[120px] flex-1 flex-col overflow-hidden rounded-xl border border-default bg-surface-primary shadow-sm transition-colors duration-200 hover:border-hover focus-within:border-focus focus-within:ring-2 focus-within:ring-focus/20">
                <div className="relative flex min-h-0 flex-auto flex-col">
                  <div
                    id={hasVariables ? writePanelId : undefined}
                    role={hasVariables ? "tabpanel" : undefined}
                    aria-labelledby={hasVariables ? writeTabId : undefined}
                    aria-hidden={showingPreview || undefined}
                    className={cn(
                      "flex min-h-0 flex-auto flex-col",
                      showingPreview && "invisible pointer-events-none"
                    )}
                  >
                    <Textarea
                      dir="auto"
                      id="snippet-replacement"
                      ref={replacementRef}
                      autoFocus={isEditing}
                      tabIndex={showingPreview ? -1 : undefined}
                      value={replacement}
                      onChange={(e) => {
                        setReplacement(e.target.value);
                        if (typedSlashTrigger(e.target.value, e.target.selectionStart)) {
                          setVarPickerOpen(true);
                        }
                      }}
                      placeholder={t("dictionary.snippets.replacementPlaceholder")}
                      className={cn(
                        "input-inline flex-auto resize-none overflow-y-auto overscroll-contain rounded-none border-0 bg-transparent leading-relaxed shadow-none focus:ring-0",
                        expanded
                          ? "min-h-0"
                          : "field-sizing-content min-h-[clamp(56px,calc(82vh-465px),140px)]"
                      )}
                    />
                  </div>
                  {hasVariables && (
                    <div
                      id={previewPanelId}
                      role="tabpanel"
                      aria-labelledby={previewTabId}
                      hidden={!showingPreview}
                      tabIndex={showingPreview ? 0 : undefined}
                      className="absolute inset-0 overflow-y-auto overscroll-contain bg-surface-secondary/20 px-3.5 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
                    >
                      {showingPreview && (
                        <p
                          dir="auto"
                          className="whitespace-pre-wrap break-words text-sm leading-relaxed text-primary/90"
                        >
                          {resolvedPreview}
                        </p>
                      )}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center justify-between gap-2 border-t border-default/50 bg-surface-secondary/25 px-3 py-2">
                  <span className="hidden text-[11px] text-secondary/70 sm:inline">
                    {showingPreview
                      ? t("dictionary.snippets.variablesCount", {
                          count: referencedVariables.size,
                        })
                      : t("dictionary.snippets.slashHint")}
                  </span>
                  <div className="ms-auto">
                    <SnippetVariablePicker
                      textareaRef={replacementRef}
                      value={replacement}
                      onChange={setReplacement}
                      context={previewContext}
                      popoverOpen={varPickerOpen}
                      onPopoverOpenChange={(next) => {
                        if (next && showingPreview) setEditorTab("write");
                        setVarPickerOpen(next);
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>

          <DialogFooter className="shrink-0 flex-row items-center justify-end gap-2 border-t border-default/60 bg-surface-secondary/40 px-6 py-4">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" size="sm" disabled={!canSave} className="relative">
              {isEditing ? t("common.save") : t("dictionary.snippets.create")}
              {guided && canSave && <GuidedTapBeacon />}
            </Button>
          </DialogFooter>
        </form>

        <button
          type="button"
          onClick={toggleExpanded}
          aria-pressed={expanded}
          aria-label={expandLabel}
          title={expandLabel}
          className="absolute end-[52px] top-4 inline-flex h-7 w-7 items-center justify-center rounded-full opacity-50 ring-offset-surface-primary transition-[opacity,background-color] hover:bg-surface-secondary/50 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 dark:hover:bg-surface-tertiary"
        >
          {expanded ? (
            <Minimize size={15} className="text-secondary" />
          ) : (
            <Maximize size={15} className="text-secondary" />
          )}
        </button>
      </DialogContent>
    </Dialog>
  );
}

interface SnippetsViewProps {
  /** Highlights New snippet -> preset pill -> Create snippet during Explore OpenWhispr. */
  guided?: boolean;
}

// Remounted when the snippets start belonging to another account, which drops
// any open draft; a save from the old instance carries its owner and is refused.
export default function SnippetsView({ guided = false }: SnippetsViewProps): React.ReactElement {
  const listsOwner = useListsOwnerRevision();
  return <SnippetsEditor key={listsOwner} listsOwner={listsOwner} guided={guided} />;
}

const SORT_STORAGE_KEY = "openwhispr:snippets-sort";

function readSortPreference(): SnippetSortKey {
  try {
    const saved = window.localStorage.getItem(SORT_STORAGE_KEY);
    return saved === "trigger" || saved === "replacement" ? saved : "created";
  } catch {
    return "created";
  }
}

function writeSortPreference(sort: SnippetSortKey): void {
  try {
    window.localStorage.setItem(SORT_STORAGE_KEY, sort);
  } catch {
    // Ignore storage write errors (e.g. restricted environments).
  }
}

function createSnippetCollator(locale?: string): Intl.Collator {
  try {
    return new Intl.Collator(locale || undefined);
  } catch {
    return new Intl.Collator();
  }
}

function sortSnippets(
  items: readonly Snippet[],
  sort: SnippetSortKey,
  collator: Intl.Collator
): readonly Snippet[] {
  if (sort === "created") return items;
  return [...items].sort((left, right) => {
    if (sort === "replacement") {
      const byReplacement = collator.compare(left.replacement, right.replacement);
      if (byReplacement !== 0) return byReplacement;
    }
    return collator.compare(left.trigger, right.trigger);
  });
}

function SnippetsEditor({
  listsOwner,
  guided = false,
}: {
  listsOwner: number;
  guided?: boolean;
}): React.ReactElement {
  const { t, i18n } = useTranslation();
  const snippets = useSettingsStore((settings) => settings.snippets);
  const setSnippets = useSettingsStore((settings) => settings.setSnippets);
  const { isSignedIn } = useAuth();
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<SnippetSortKey>(readSortPreference);
  const collator = useMemo(
    () => createSnippetCollator(snippetLocale(i18n.language)),
    [i18n.language]
  );
  const platform = getCachedPlatform();
  const [importError, setImportError] = useState<{ title: string; description: string } | null>(
    null
  );
  const {
    state: importState,
    rendererPlan: importPlan,
    startImport,
    toggleEntity: toggleImportEntity,
    confirmImport,
    closeDialog: closeImportDialog,
  } = useCompetitorImport({
    defaultSelection: {
      dictionary: false,
      snippets: true,
      transcriptions: false,
      notes: false,
      appRules: false,
      customTransforms: false,
    },
    onError: (title, description) => setImportError({ title, description }),
  });
  const importPicking = importState.phase === "picking";
  const [editorState, setEditorState] = useState<{ open: boolean; snippet: Snippet | null }>({
    open: false,
    snippet: null,
  });
  const [referralLink, setReferralLink] = useState<string | null>(null);

  useEffect(() => {
    if (!isSignedIn) {
      setReferralLink(null);
      return;
    }
    let cancelled = false;
    void Promise.resolve(window.electronAPI?.getReferralStats?.())
      .then((stats) => {
        if (!cancelled && typeof stats?.referralLink === "string" && stats.referralLink.trim()) {
          setReferralLink(stats.referralLink.trim());
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isSignedIn]);

  const presets = useMemo<SnippetPreset[]>(() => {
    const items: SnippetPreset[] = [
      {
        id: "signoff",
        label: t("dictionary.snippets.presets.signoffLabel"),
        trigger: t("dictionary.snippets.presets.signoffTrigger"),
        replacement: `${t("dictionary.snippets.presets.signoffGreeting")}\n{{first_name}}`,
        icon: Mail,
      },
      {
        id: "quickLink",
        label: t("dictionary.snippets.presets.quickLinkLabel"),
        trigger: t("dictionary.snippets.presets.quickLinkTrigger"),
        replacement: `${t("dictionary.snippets.presets.quickLinkPrefix")} {{clipboard}}`,
        icon: Link,
      },
    ];
    if (referralLink) {
      items.unshift({
        id: "referral",
        label: t("dictionary.snippets.presets.referralLabel"),
        trigger: t("dictionary.snippets.presets.referralTrigger"),
        replacement: t("dictionary.snippets.presets.referralReplacement", { link: referralLink }),
        icon: Gift,
      });
    }
    return items;
  }, [referralLink, t]);

  const triggerExists = (value: string, except?: string) => {
    const lower = value.toLowerCase();
    const exceptLower = except?.toLowerCase();
    return snippets.some((s) => {
      const existing = s.trigger.toLowerCase();
      return existing === lower && existing !== exceptLower;
    });
  };

  const handleSortChange = (nextSort: SnippetSortKey) => {
    setSort(nextSort);
    writeSortPreference(nextSort);
  };

  const trimmedSearch = search.trim();
  const searchQuery = trimmedSearch.toLowerCase();
  const visibleSnippets = useMemo(() => {
    const filtered = searchQuery
      ? snippets.filter(
          (s) =>
            s.trigger.toLowerCase().includes(searchQuery) ||
            s.replacement.toLowerCase().includes(searchQuery)
        )
      : snippets;
    return sortSnippets(filtered, sort, collator);
  }, [snippets, searchQuery, sort, collator]);

  const handleSave = (saved: Snippet) => {
    if (editorState.snippet) {
      setSnippets(
        snippets.map((s) => (s.trigger === editorState.snippet?.trigger ? saved : s)),
        listsOwner
      );
    } else {
      setSnippets([...snippets, saved], listsOwner);
    }
    setEditorState({ open: false, snippet: null });
  };

  const handleRemove = (removed: string) => {
    const next = snippets.filter((s) => s.trigger !== removed);
    setSnippets(next, listsOwner);
    if (next.length === 0) setSearch("");
  };

  const renderImportDropdown = (trigger: React.ReactElement) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => void startImport("wispr-flow", "auto")}>
          {t("settings.competitorImport.sources.wispr-flow.name")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void startImport("superwhisper", "auto")}>
          {t("settings.competitorImport.sources.superwhisper.name")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void startImport("aqua-voice", "auto")}>
          {t("settings.competitorImport.sources.aqua-voice.name")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void startImport("voiceink", "auto")}>
          {t("settings.competitorImport.sources.voiceink.name")}
        </DropdownMenuItem>
        {platform === "darwin" && (
          <DropdownMenuItem onSelect={() => void startImport("macos-text-replacements", "auto")}>
            {t("settings.competitorImport.sources.macos-text-replacements.name")}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => void startImport("macwhisper", "pick")}>
          {t("settings.competitorImport.sources.macwhisper.name")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void startImport("gboard", "pick")}>
          {t("settings.competitorImport.sources.gboard.name")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void startImport("generic", "pick")}>
          {t("settings.competitorImport.sources.generic.name")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div
      className={cn(PAGE_CONTENT_WIDTH_CLASS, "@container/snippets flex flex-col gap-3 px-6 py-5")}
    >
      <ImportPreviewDialog
        state={importState}
        rendererPlan={importPlan}
        onToggleEntity={toggleImportEntity}
        onConfirm={() => void confirmImport()}
        onClose={closeImportDialog}
      />
      <Dialog
        open={importError !== null}
        onOpenChange={(open) => {
          if (!open) setImportError(null);
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{importError?.title ?? ""}</DialogTitle>
            <DialogDescription>{importError?.description ?? ""}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button size="sm" onClick={() => setImportError(null)}>
              {t("common.close")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <SnippetEditorDialog
        open={editorState.open}
        snippet={editorState.snippet}
        presets={presets}
        guided={guided && snippets.length === 0}
        onOpenChange={(open) => {
          if (!open) setEditorState({ open: false, snippet: null });
        }}
        triggerExists={triggerExists}
        onSave={handleSave}
      />

      {snippets.length > 0 && (
        <SnippetsToolbar
          search={search}
          onSearchChange={setSearch}
          sort={sort}
          onSortChange={handleSortChange}
          onNewSnippet={() => setEditorState({ open: true, snippet: null })}
        />
      )}

      {/* ─── Snippet list / empty state ─── */}
      <div
        className={cn(
          CARD_SURFACE_CLASS,
          "shadow-sm",
          snippets.length > 0
            ? "px-4 py-3"
            : "relative overflow-hidden rounded-3xl dark:bg-surface-secondary"
        )}
      >
        {snippets.length > 0 && (
          <>
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-primary/45">
                {t("dictionary.snippets.title")}
              </h3>
              {renderImportDropdown(
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={importPicking}
                  className="h-6 gap-1 px-2 text-xs text-primary/60"
                >
                  {importPicking ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Upload size={12} />
                  )}
                  {t("dictionary.snippets.importMenu")}
                </Button>
              )}
            </div>
            <div className="mt-2.5 border-t border-dashed border-text-primary/10" />
          </>
        )}

        {snippets.length === 0 ? (
          <div className="flex min-h-64 items-start px-6 py-6">
            <div className="relative z-10 w-full min-w-0 md:w-3/5">
              <h2 className="text-xl font-normal leading-snug text-primary">
                {t("dictionary.snippets.emptyTitle")} {t("dictionary.snippets.emptyTitleAccent")}
              </h2>
              <p className="mt-3 max-w-xl text-base leading-relaxed text-primary/50 dark:text-primary/65">
                {t("dictionary.snippets.emptyDescription")}
              </p>
              <div className="mt-6 flex flex-wrap items-center gap-2">
                <Button
                  className="relative px-5 font-normal"
                  onClick={() => setEditorState({ open: true, snippet: null })}
                >
                  <Plus size={16} />
                  {t("dictionary.snippets.new")}
                  {guided && !editorState.open && <GuidedTapBeacon />}
                </Button>
                {renderImportDropdown(
                  <Button variant="outline" disabled={importPicking} className="px-4 font-normal">
                    {importPicking ? (
                      <Loader2 size={15} className="animate-spin" />
                    ) : (
                      <Upload size={15} />
                    )}
                    {t("dictionary.snippets.importMenu")}
                  </Button>
                )}
              </div>
            </div>
            <DictionaryEmptyIllustration variant="snippets" />
          </div>
        ) : visibleSnippets.length === 0 ? (
          <p className="py-6 text-center text-xs text-primary/45">
            {t("dictionary.noMatches", { word: trimmedSearch })}
          </p>
        ) : (
          <ul>
            {visibleSnippets.map((snippet) => (
              <li
                key={snippet.trigger}
                className="group flex h-9 items-center gap-2 border-b border-text-primary/4 last:border-b-0"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span dir="auto" className="shrink-0 text-xs text-primary/60">
                    {snippet.trigger}
                  </span>
                  <span className="shrink-0 text-xs text-primary/45">→</span>
                  <span dir="auto" className="truncate text-xs text-primary/45">
                    {snippet.replacement}
                  </span>
                </div>
                <div className="flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100">
                  <button
                    type="button"
                    onClick={() => setEditorState({ open: true, snippet })}
                    aria-label={t("dictionary.snippets.edit", { trigger: snippet.trigger })}
                    className="p-1 text-primary/45 transition-colors hover:text-primary/60"
                  >
                    <Pencil size={11} />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRemove(snippet.trigger)}
                    aria-label={t("dictionary.snippets.remove", { trigger: snippet.trigger })}
                    className="p-1 text-primary/45 transition-colors hover:text-red/70"
                  >
                    <X size={11} strokeWidth={2} />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
