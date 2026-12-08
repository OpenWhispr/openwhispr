import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Calendar,
  ChevronDown,
  ClipboardCheck,
  Clock,
  CornerDownLeft,
  Eye,
  Gift,
  Globe,
  Link,
  Mail,
  Mic,
  Pencil,
  Plus,
  Search,
  Sparkles,
  User,
  X,
  type IconComponent,
} from "./icons";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "./ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Button } from "./ui/button";
import { PAGE_CONTENT_WIDTH_CLASS } from "./ui/pageWidth";
import { cn } from "./lib/utils";
import { CARD_SURFACE_CLASS } from "./ui/surfaces";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Textarea } from "./ui/textarea";
import { useSettingsStore } from "../stores/settingsStore";
import { useAuth } from "../hooks/useAuth";
import { useListsOwnerRevision } from "../hooks/useListsOwnerRevision";
import { getCachedPlatform } from "../utils/platform";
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

const QUICK_VARIABLES: readonly SnippetVariableName[] = ["clipboard", "date"];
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

interface SnippetVariablePickerProps {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (value: string) => void;
  context: SnippetVariableContext;
  popoverOpen?: boolean;
  onPopoverOpenChange?: (open: boolean) => void;
  showQuickPicks?: boolean;
}

function SnippetVariablePicker({
  textareaRef,
  value,
  onChange,
  context,
  popoverOpen,
  onPopoverOpenChange,
  showQuickPicks = true,
}: SnippetVariablePickerProps): React.ReactElement {
  const { t } = useTranslation();
  const [internalOpen, setInternalOpen] = useState(false);
  const [search, setSearch] = useState("");
  const open = popoverOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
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
    <div className="flex flex-wrap items-center gap-1.5">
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
          align="start"
          side="bottom"
          className="w-72 sm:w-80 overflow-hidden rounded-xl border border-default/80 bg-surface-primary p-0 shadow-lg"
        >
          <div className="border-b border-default/60 p-2">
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
          <div className="max-h-64 overflow-y-auto p-1.5">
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

      {showQuickPicks && (
        <div className="hidden items-center gap-1 sm:flex">
          {QUICK_VARIABLES.map((name) => {
            const Icon = VARIABLE_ICONS[name];
            return (
              <button
                key={name}
                type="button"
                data-snippet-quick-variable={name}
                onClick={() => insert(name)}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-transparent bg-surface-secondary/50 px-2 text-xs text-secondary transition-colors hover:border-default/80 hover:bg-surface-secondary hover:text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand-solid/50"
              >
                <Icon size={12} className="shrink-0 opacity-75" />
                <span>{t(`dictionary.snippets.variables.quick.${name}`)}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface SnippetLivePreviewProps {
  value: string;
  context: SnippetVariableContext;
}

function SnippetLivePreview({
  value,
  context,
}: SnippetLivePreviewProps): React.ReactElement | null {
  const { t } = useTranslation();
  const referenced = useMemo(() => findTemplateVariables(value), [value]);
  if (referenced.size === 0) return null;

  const resolved = resolveSnippetVariables(value, context);
  return (
    <div className="rounded-lg border border-default/60 bg-surface-secondary/35 px-3 py-2">
      <div className="flex items-center justify-between gap-2 text-[11px] text-secondary/80">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <Eye size={12} className="text-brand-solid/80" />
          {t("dictionary.snippets.previewLabel")}
        </span>
        <span>{t("dictionary.snippets.variablesCount", { count: referenced.size })}</span>
      </div>
      <p
        dir="auto"
        className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-primary/85"
      >
        {resolved}
      </p>
    </div>
  );
}

function typedSlashTrigger(value: string, selectionStart: number | null): boolean {
  return (
    selectionStart != null &&
    selectionStart > 0 &&
    value[selectionStart - 1] === "/" &&
    (selectionStart === 1 || /\s/.test(value[selectionStart - 2]))
  );
}

interface SnippetPreset {
  id: string;
  label: string;
  trigger: string;
  replacement: string;
  icon: IconComponent;
}

interface EditSnippetDialogProps {
  snippet: Snippet | null;
  onOpenChange: (open: boolean) => void;
  triggerExists: (trigger: string, except: string) => boolean;
  onSave: (snippet: Snippet) => void;
}

function EditSnippetDialog({
  snippet,
  onOpenChange,
  triggerExists,
  onSave,
}: EditSnippetDialogProps) {
  const { t } = useTranslation();
  const [trigger, setTrigger] = useState("");
  const [replacement, setReplacement] = useState("");
  const [varPickerOpen, setVarPickerOpen] = useState(false);
  const replacementRef = useRef<HTMLTextAreaElement>(null);
  const previewContext = useSnippetPreviewContext(!!snippet);

  useEffect(() => {
    if (snippet) {
      setTrigger(snippet.trigger);
      setReplacement(snippet.replacement);
      setVarPickerOpen(false);
    }
  }, [snippet]);

  const trimmedTrigger = trigger.trim();
  const duplicate = !!snippet && !!trimmedTrigger && triggerExists(trimmedTrigger, snippet.trigger);
  const canSave = !!trimmedTrigger && !!replacement.trim() && !duplicate;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSave) return;
    onSave({ trigger: trimmedTrigger, replacement: replacement.trim() });
  }

  return (
    <Dialog open={!!snippet} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("dictionary.snippets.editTitle")}</DialogTitle>
          <DialogDescription>{t("dictionary.snippets.dialogDescription")}</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="snippet-trigger" className="text-xs font-medium">
              {t("dictionary.snippets.triggerLabel")}
            </Label>
            <Input
              dir="auto"
              id="snippet-trigger"
              value={trigger}
              onChange={(e) => setTrigger(e.target.value)}
              placeholder={t("dictionary.snippets.triggerPlaceholder")}
              maxLength={80}
            />
            {duplicate && <p className="text-xs text-red">{t("dictionary.snippets.duplicate")}</p>}
          </div>
          <div className="space-y-2">
            <Label htmlFor="snippet-replacement" className="text-xs font-medium">
              {t("dictionary.snippets.replacementLabel")}
            </Label>
            <Textarea
              dir="auto"
              id="snippet-replacement"
              ref={replacementRef}
              autoFocus
              value={replacement}
              onChange={(e) => {
                setReplacement(e.target.value);
                if (typedSlashTrigger(e.target.value, e.target.selectionStart)) {
                  setVarPickerOpen(true);
                }
              }}
              placeholder={t("dictionary.snippets.replacementPlaceholder")}
              className="min-h-[96px] text-xs"
            />
            <SnippetLivePreview value={replacement} context={previewContext} />
            <SnippetVariablePicker
              textareaRef={replacementRef}
              value={replacement}
              onChange={setReplacement}
              context={previewContext}
              popoverOpen={varPickerOpen}
              onPopoverOpenChange={setVarPickerOpen}
            />
          </div>
          <DialogFooter className="pt-2">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" disabled={!canSave}>
              {t("common.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// Remounted when the snippets start belonging to another account, which drops
// any open draft; a save from the old instance carries its owner and is refused.
export default function SnippetsView(): React.ReactElement {
  const listsOwner = useListsOwnerRevision();
  return <SnippetsEditor key={listsOwner} listsOwner={listsOwner} />;
}

function SnippetsEditor({ listsOwner }: { listsOwner: number }): React.ReactElement {
  const { t } = useTranslation();
  const snippets = useSettingsStore((settings) => settings.snippets);
  const setSnippets = useSettingsStore((settings) => settings.setSnippets);
  const { isSignedIn } = useAuth();
  const [trigger, setTrigger] = useState("");
  const [expansion, setExpansion] = useState("");
  const [showEmptyInput, setShowEmptyInput] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [varPickerOpen, setVarPickerOpen] = useState(false);
  const [editing, setEditing] = useState<Snippet | null>(null);
  const [referralLink, setReferralLink] = useState<string | null>(null);
  const triggerInputRef = useRef<HTMLInputElement>(null);
  const expansionRef = useRef<HTMLTextAreaElement>(null);
  const previewContext = useSnippetPreviewContext(panelOpen);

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
      items.splice(1, 0, {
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

  const trimmedTrigger = trigger.trim();
  const duplicate = !!trimmedTrigger && triggerExists(trimmedTrigger);

  const searchQuery = trimmedTrigger.toLowerCase();
  const visibleSnippets =
    searchQuery && !panelOpen
      ? snippets.filter(
          (s) =>
            s.trigger.toLowerCase().includes(searchQuery) ||
            s.replacement.toLowerCase().includes(searchQuery)
        )
      : snippets;

  const openPanel = () => {
    if (!trimmedTrigger || duplicate) return;
    setPanelOpen(true);
  };

  const closePanel = () => {
    setPanelOpen(false);
    setVarPickerOpen(false);
    setExpansion("");
    // After the first snippet the trigger input remounts outside the empty card.
    requestAnimationFrame(() => triggerInputRef.current?.focus());
  };

  const applyPreset = (preset: SnippetPreset) => {
    setShowEmptyInput(true);
    setTrigger(preset.trigger);
    setExpansion(preset.replacement);
    setPanelOpen(true);
    requestAnimationFrame(() => {
      expansionRef.current?.focus();
    });
  };

  const handleCreate = () => {
    setSnippets(
      [...snippets, { trigger: trimmedTrigger, replacement: expansion.trim() }],
      listsOwner
    );
    setTrigger("");
    setShowEmptyInput(false);
    closePanel();
  };

  const handleSaveEdit = (snippet: Snippet) => {
    setSnippets(
      snippets.map((s) => (s.trigger === editing?.trigger ? snippet : s)),
      listsOwner
    );
    setEditing(null);
  };

  const handleRemove = (removed: string) => {
    setSnippets(
      snippets.filter((s) => s.trigger !== removed),
      listsOwner
    );
  };

  const canCreate = !!trimmedTrigger && !!expansion.trim() && !duplicate;

  const presetRow = (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="inline-flex items-center gap-1 text-[11px] text-primary/45">
        <Sparkles size={11} />
        {t("dictionary.snippets.presets.label")}
      </span>
      {presets.map((preset) => {
        const Icon = preset.icon;
        const alreadySaved = triggerExists(preset.trigger);
        return (
          <button
            key={preset.id}
            type="button"
            disabled={alreadySaved}
            onClick={() => applyPreset(preset)}
            className="inline-flex items-center gap-1.5 rounded-full border border-default/70 bg-surface-primary/80 px-2.5 py-1 text-xs text-primary/75 transition-colors enabled:hover:border-brand-solid/45 enabled:hover:text-primary disabled:cursor-default disabled:opacity-45"
          >
            <Icon size={11} className="shrink-0 text-brand-solid/80" />
            <span>{preset.label}</span>
          </button>
        );
      })}
    </div>
  );

  const collapsedTriggerInput = (
    <div className="space-y-2">
      <div className="relative">
        <Input
          dir="auto"
          ref={triggerInputRef}
          autoFocus={snippets.length === 0}
          placeholder={t("dictionary.snippets.addPlaceholder")}
          value={trigger}
          onChange={(e) => setTrigger(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") openPanel();
            if (e.key === "Escape" && snippets.length === 0 && !panelOpen) setShowEmptyInput(false);
          }}
          maxLength={80}
          className="h-10 w-full rounded-full! pe-16 text-sm placeholder:text-primary/45"
        />
        <button
          type="button"
          onClick={openPanel}
          disabled={!trimmedTrigger || duplicate}
          aria-label={t("dictionary.snippets.create")}
          className="absolute end-3 top-1/2 flex -translate-y-1/2 items-center gap-1 text-xs text-primary/45 transition-colors enabled:hover:text-brand-solid disabled:text-primary/45"
        >
          {t("dictionary.add")}
          <CornerDownLeft size={12} />
        </button>
      </div>
      {duplicate && <p className="text-xs text-red">{t("dictionary.snippets.duplicate")}</p>}
    </div>
  );

  const unifiedComposer = (
    <div className="space-y-2">
      <div className="overflow-hidden rounded-2xl border border-brand-solid/35 bg-surface-primary/80 transition-shadow focus-within:border-brand-solid/55 focus-within:ring-2 focus-within:ring-brand-solid/15 dark:border-brand-solid/40">
        {/* Spoken trigger header row */}
        <div className="flex items-center gap-2 border-b border-default/60 px-3.5 py-2">
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-surface-secondary/70 px-2.5 py-0.5 text-[11px] font-medium text-secondary">
            <Mic size={11} />
            {t("dictionary.snippets.whenISay")}
          </span>
          <Input
            dir="auto"
            value={trigger}
            onChange={(e) => setTrigger(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                expansionRef.current?.focus();
              }
              if (e.key === "Escape") closePanel();
            }}
            placeholder={t("dictionary.snippets.triggerPlaceholder")}
            maxLength={80}
            className="h-7 flex-1 border-0! bg-transparent! px-1 text-sm font-medium text-primary shadow-none! ring-0! placeholder:text-primary/45 hover:border-0! focus:border-0! focus:ring-0! focus-visible:border-0! focus-visible:ring-0!"
          />
        </div>
        {duplicate && (
          <p className="border-b border-default/50 bg-red/5 px-3.5 py-1.5 text-xs text-red">
            {t("dictionary.snippets.duplicate")}
          </p>
        )}

        {/* Expansion body + automatic live preview */}
        <div className="space-y-2 px-3.5 pb-3 pt-2.5">
          <div className="flex items-center justify-between gap-2 text-[11px] text-secondary/75">
            <span>{t("dictionary.snippets.insertTextLabel")}</span>
            <span className="hidden sm:inline">{t("dictionary.snippets.slashHint")}</span>
          </div>
          <Textarea
            dir="auto"
            ref={expansionRef}
            autoFocus
            value={expansion}
            onChange={(e) => {
              setExpansion(e.target.value);
              if (typedSlashTrigger(e.target.value, e.target.selectionStart)) {
                setVarPickerOpen(true);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !varPickerOpen) closePanel();
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && canCreate) handleCreate();
            }}
            placeholder={t("dictionary.snippets.replacementPlaceholder")}
            rows={4}
            className="min-h-[84px] resize-none rounded-none border-0! bg-transparent! p-0 text-sm leading-relaxed text-primary shadow-none! ring-0! placeholder:text-primary/45 hover:border-0! focus:border-0! focus:ring-0! focus-visible:border-0! focus-visible:ring-0!"
          />
          <SnippetLivePreview value={expansion} context={previewContext} />
        </div>

        {/* Clean action footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-default/60 bg-surface-secondary/30 px-3 py-2">
          <SnippetVariablePicker
            textareaRef={expansionRef}
            value={expansion}
            onChange={setExpansion}
            context={previewContext}
            popoverOpen={varPickerOpen}
            onPopoverOpenChange={setVarPickerOpen}
          />
          <div className="ms-auto flex items-center gap-2">
            <div dir="ltr" className="hidden items-center gap-0.5 sm:flex">
              <kbd className="rounded border border-default/70 bg-surface-primary/80 px-1 py-px font-mono text-[10px] leading-tight text-secondary/70">
                {getCachedPlatform() === "darwin" ? "⌘" : "Ctrl"}
              </kbd>
              <kbd className="rounded border border-default/70 bg-surface-primary/80 px-1 py-px font-mono text-[10px] leading-tight text-secondary/70">
                ⏎
              </kbd>
            </div>
            <Button variant="ghost" size="sm" onClick={closePanel}>
              {t("common.cancel")}
            </Button>
            <Button size="sm" onClick={handleCreate} disabled={!canCreate}>
              {t("dictionary.snippets.create")}
            </Button>
          </div>
        </div>
      </div>
      {presetRow}
    </div>
  );

  return (
    <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "flex flex-col gap-3 px-6 py-5")}>
      <EditSnippetDialog
        snippet={editing}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
        triggerExists={triggerExists}
        onSave={handleSaveEdit}
      />

      {/* ─── Add snippet / unified composer ─── */}
      {snippets.length > 0 && (panelOpen ? unifiedComposer : collapsedTriggerInput)}
      {snippets.length > 0 && !panelOpen && !searchQuery && presetRow}

      {/* ─── Snippet list ─── */}
      <div
        className={cn(
          CARD_SURFACE_CLASS,
          "shadow-sm",
          snippets.length > 0
            ? "px-4 py-3"
            : "relative overflow-hidden rounded-3xl dark:bg-surface-window"
        )}
      >
        {snippets.length > 0 && (
          <>
            <h3 className="text-xs font-semibold text-primary/45">
              {t("dictionary.snippets.title")}
            </h3>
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
              {showEmptyInput ? (
                <div className="mt-6 max-w-lg space-y-3">
                  {panelOpen ? unifiedComposer : collapsedTriggerInput}
                </div>
              ) : (
                <div className="mt-6 space-y-3">
                  <Button className="px-5 font-normal" onClick={() => setShowEmptyInput(true)}>
                    <Plus size={16} />
                    {t("dictionary.snippets.new")}
                  </Button>
                  {presetRow}
                </div>
              )}
            </div>
            <DictionaryEmptyIllustration variant="snippets" />
          </div>
        ) : visibleSnippets.length === 0 ? (
          <p className="py-6 text-center text-xs text-primary/45">
            {t("dictionary.noMatches", { word: trimmedTrigger })}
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
                    onClick={() => setEditing(snippet)}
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
