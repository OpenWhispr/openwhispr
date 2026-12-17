import { useState, useEffect, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Sparkles, Trash2, Loader2, Plus, Zap, ChevronUp, ChevronDown, X } from "../icons";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Toggle } from "../ui/toggle";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs";
import { useToast } from "../ui/useToast";
import { cn } from "../lib/utils";
import {
  useActionsOfKind,
  initializeActions,
  getActionName,
  resolveDefaultTemplate,
} from "../../stores/actionStore";
import { useSettingsStore } from "../../stores/settingsStore";
import { GENERATE_NOTES_KEY, NOTE_ACTION_LIMITS } from "../../helpers/builtinActions";
import { normalizeSections } from "../../helpers/templatePrompts";
import { getActionIcon } from "./actionIcons";
import type { ActionItem, ActionKind, TemplateSection } from "../../types/electron";

export interface ActionManagerRequest {
  kind: ActionKind;
  actionId?: number;
  create?: boolean;
}

interface ActionManagerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialKind: ActionKind;
  initialActionId?: number | null;
  initialCreate?: boolean;
}

// Rows keep a stable key while sections are reordered or removed.
type SectionDraft = TemplateSection & { key: string };

const toDrafts = (sections: TemplateSection[] | null): SectionDraft[] =>
  (sections ?? []).map((section) => ({ ...section, key: crypto.randomUUID() }));

const TEXTAREA_CLASS = cn(
  "w-full rounded border border-default/70 bg-surface-primary px-3.5 py-3 text-sm text-primary leading-relaxed transition-colors duration-200 outline-none resize-none",
  "placeholder:text-secondary/70",
  "hover:border-hover",
  "focus-visible:border-brand-solid focus-visible:ring-2 focus-visible:ring-brand-solid/10",
  "dark:bg-surface-secondary dark:border-default/60",
  "dark:focus-visible:border-focus dark:focus-visible:ring-focus/10",
  "disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 disabled:bg-surface-secondary",
  "font-mono text-[13px]"
);

const ICON_BUTTON_CLASS =
  "p-1 rounded-md text-secondary/70 hover:text-primary/70 hover:bg-text-primary/5 transition-colors duration-150 disabled:opacity-30 disabled:pointer-events-none";

export default function ActionManagerDialog({
  open,
  onOpenChange,
  initialKind,
  initialActionId = null,
  initialCreate = false,
}: ActionManagerDialogProps) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [kind, setKind] = useState<ActionKind>(initialKind);
  const items = useActionsOfKind(kind);
  const templates = useActionsOfKind("template");
  const defaultSummaryTemplateId = useSettingsStore((state) => state.defaultSummaryTemplateId);
  const setDefaultSummaryTemplateId = useSettingsStore(
    (state) => state.setDefaultSummaryTemplateId
  );
  const defaultTemplate = resolveDefaultTemplate(templates, defaultSummaryTemplateId);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [prompt, setPrompt] = useState("");
  const [sections, setSections] = useState<SectionDraft[]>([]);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingOpenRef = useRef<{
    kind: ActionKind;
    actionId: number | null;
    create: boolean;
  } | null>(null);
  const isTemplate = kind === "template";

  const clearFocusTimer = useCallback(() => {
    if (focusTimerRef.current !== null) {
      clearTimeout(focusTimerRef.current);
      focusTimerRef.current = null;
    }
  }, []);

  const scheduleNameFocus = useCallback(() => {
    clearFocusTimer();
    focusTimerRef.current = setTimeout(() => {
      focusTimerRef.current = null;
      nameInputRef.current?.focus();
    }, 50);
  }, [clearFocusTimer]);

  const resetForm = useCallback(() => {
    setName("");
    setDescription("");
    setPrompt("");
    setSections([]);
    setEditingId(null);
  }, []);

  const showKind = (next: ActionKind) => {
    pendingOpenRef.current = null;
    clearFocusTimer();
    setKind(next);
    setIsCreating(false);
    setSelectedId(null);
    resetForm();
  };

  useEffect(() => {
    if (!open) {
      clearFocusTimer();
      pendingOpenRef.current = null;
      setSelectedId(null);
      setIsCreating(false);
      resetForm();
      return;
    }
    void initializeActions().catch(() => {});
    pendingOpenRef.current = {
      kind: initialKind,
      actionId: initialActionId ?? null,
      create: initialCreate,
    };
    setKind(initialKind);
    setSelectedId(null);
    resetForm();
    if (initialCreate) {
      setIsCreating(true);
      scheduleNameFocus();
    } else {
      setIsCreating(false);
      clearFocusTimer();
    }
    return () => clearFocusTimer();
  }, [
    open,
    initialKind,
    initialActionId,
    initialCreate,
    clearFocusTimer,
    resetForm,
    scheduleNameFocus,
  ]);

  const handleSelectAction = useCallback(
    (action: ActionItem) => {
      pendingOpenRef.current = null;
      clearFocusTimer();
      setSelectedId(action.id);
      setEditingId(action.id);
      setName(action.name);
      setDescription(action.description);
      setPrompt(action.prompt);
      setSections(toDrafts(action.sections));
      setIsCreating(false);
    },
    [clearFocusTimer]
  );

  // Auto-select the requested or first item once the target tab is active
  useEffect(() => {
    if (!open) return;
    if (isCreating) {
      if (pendingOpenRef.current?.create) pendingOpenRef.current = null;
      return;
    }
    if (items.length === 0 || selectedId !== null) return;
    const pending = pendingOpenRef.current;
    if (pending) {
      if (pending.create || pending.kind !== kind) return;
      pendingOpenRef.current = null;
      const target =
        pending.actionId != null ? items.find((item) => item.id === pending.actionId) : undefined;
      handleSelectAction(target ?? items[0]);
      return;
    }
    handleSelectAction(items[0]);
  }, [open, kind, items, selectedId, isCreating, handleSelectAction]);

  const handleNewAction = () => {
    pendingOpenRef.current = null;
    resetForm();
    setSelectedId(null);
    setIsCreating(true);
    scheduleNameFocus();
  };

  const handleDelete = async (id: number) => {
    await window.electronAPI.deleteAction(id);
    if (selectedId === id) {
      setSelectedId(null);
      setIsCreating(false);
      resetForm();
    }
  };

  const updateSection = (key: string, patch: Partial<TemplateSection>) =>
    setSections((current) => current.map((s) => (s.key === key ? { ...s, ...patch } : s)));

  const moveSection = (index: number, offset: number) =>
    setSections((current) => {
      const next = [...current];
      [next[index], next[index + offset]] = [next[index + offset], next[index]];
      return next;
    });

  const savedSections: TemplateSection[] = normalizeSections(sections);
  // A section without a heading isn't saved, so its instruction would be lost.
  const hasHeadlessInstruction = sections.some(
    (section) => section.instruction.trim() && normalizeSections([section]).length === 0
  );
  const canSave =
    !!name.trim() &&
    !hasHeadlessInstruction &&
    (isTemplate ? !!prompt.trim() || savedSections.length > 0 : !!prompt.trim());

  const handleSave = async () => {
    if (!canSave) return;
    setIsSaving(true);
    try {
      const fields = isTemplate ? { sections: savedSections } : {};
      const result =
        editingId !== null
          ? await window.electronAPI.updateAction(editingId, {
              name: name.trim(),
              description: description.trim(),
              prompt: prompt.trim(),
              ...fields,
            })
          : await window.electronAPI.createAction(
              name.trim(),
              description.trim(),
              prompt.trim(),
              undefined,
              { kind, ...fields }
            );
      if (!result.success) {
        toast({ title: t("notes.actions.errors.saveFailed"), variant: "destructive" });
        return;
      }
      if (editingId === null) {
        if (result.action) {
          handleSelectAction(result.action);
        } else {
          setIsCreating(false);
        }
      }
    } catch {
      toast({ title: t("notes.actions.errors.saveFailed"), variant: "destructive" });
    } finally {
      setIsSaving(false);
    }
  };

  const showEditor = isCreating || selectedId !== null;
  const selectedAction = items.find((a) => a.id === selectedId);
  const handleDefaultChange = (checked: boolean): void => {
    if (!selectedAction || !isTemplate || isSaving) return;
    try {
      setDefaultSummaryTemplateId(checked ? selectedAction.client_id : GENERATE_NOTES_KEY);
    } catch {
      toast({ title: t("notes.templates.defaultSaveFailed"), variant: "destructive" });
    }
  };
  const hasUnsavedChanges = isCreating
    ? name.trim() !== "" || prompt.trim() !== "" || savedSections.length > 0
    : selectedAction
      ? name !== selectedAction.name ||
        description !== selectedAction.description ||
        prompt !== selectedAction.prompt ||
        JSON.stringify(savedSections) !== JSON.stringify(selectedAction.sections ?? [])
      : false;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-4xl p-0 gap-0 overflow-hidden">
        {/* Hidden accessible title */}
        <DialogTitle className="sr-only">{t("notes.templates.managerTitle")}</DialogTitle>

        <div className="flex h-[min(44rem,85vh)]">
          {/* Left panel — template/action list */}
          <div
            // Keep the draft selected until the save has finished.
            inert={isSaving}
            className={cn(
              "w-56 shrink-0 border-e border-default flex flex-col bg-surface-primary/50 dark:bg-surface-secondary/30",
              isSaving && "opacity-60"
            )}
          >
            {/* List header */}
            <div className="flex items-center gap-1.5 px-3 pt-3.5 pb-2">
              <Tabs
                value={kind}
                onValueChange={(value) => showKind(value as ActionKind)}
                className="flex-1 min-w-0"
              >
                <TabsList variant="pill" className="w-full">
                  <TabsTrigger value="template" variant="pill" className="flex-1 px-2 text-xs">
                    {t("notes.templates.tab")}
                  </TabsTrigger>
                  <TabsTrigger value="action" variant="pill" className="flex-1 px-2 text-xs">
                    {t("notes.actions.tab")}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
              <button
                onClick={handleNewAction}
                className={cn(
                  "p-1 rounded-md",
                  "text-secondary/70 hover:text-primary/70",
                  "hover:bg-text-primary/5",
                  "active:bg-text-primary/8",
                  "transition-colors duration-150"
                )}
                aria-label={t(
                  isTemplate ? "notes.templates.addTemplate" : "notes.actions.addAction"
                )}
              >
                <Plus size={13} />
              </button>
            </div>

            {/* Template/action list */}
            <div className="flex-1 overflow-y-auto px-1.5 pb-2">
              {items.length === 0 && !isCreating ? (
                <div className="flex flex-col items-center justify-center h-full px-4 text-center">
                  <Zap size={20} className="text-secondary/70 mb-2" />
                  <p className="text-xs text-secondary/70 leading-relaxed">
                    {t(isTemplate ? "notes.templates.noTemplates" : "notes.actions.noActions")}
                  </p>
                  <button
                    onClick={handleNewAction}
                    className="text-xs text-accent/80 hover:text-accent mt-2 transition-colors duration-150 focus:outline-none focus-visible:ring-1 focus-visible:ring-focus/30 rounded"
                  >
                    {t(isTemplate ? "notes.templates.addTemplate" : "notes.actions.addAction")}
                  </button>
                </div>
              ) : (
                <div className="space-y-0.5">
                  {items.map((action) => {
                    const Icon = isTemplate ? Sparkles : getActionIcon(action);
                    return (
                      <div
                        key={action.id}
                        onClick={() => handleSelectAction(action)}
                        className={cn(
                          "flex items-center gap-2 w-full px-2.5 py-2 rounded-md text-start group cursor-pointer",
                          "transition-colors duration-150",
                          selectedId === action.id && !isCreating
                            ? "bg-accent-solid/8 dark:bg-accent-solid/10"
                            : "hover:bg-text-primary/3"
                        )}
                      >
                        <Icon
                          size={12}
                          className={cn(
                            "shrink-0 transition-colors duration-150",
                            selectedId === action.id && !isCreating
                              ? "text-accent-solid/60"
                              : "text-secondary/70"
                          )}
                        />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={cn(
                                "text-xs font-medium truncate",
                                selectedId === action.id && !isCreating
                                  ? "text-primary"
                                  : "text-primary/70"
                              )}
                            >
                              {getActionName(action, t)}
                            </span>
                            {action.is_builtin === 1 && (
                              <span className="text-[10px] font-medium px-1 py-px rounded bg-text-primary/5 text-secondary/70 shrink-0">
                                {t("notes.actions.builtIn")}
                              </span>
                            )}
                            {action.client_id === defaultTemplate?.client_id && (
                              <span className="text-[10px] font-medium px-1 py-px rounded bg-accent-solid/10 text-accent shrink-0">
                                {t("notes.templates.defaultBadge")}
                              </span>
                            )}
                          </div>
                        </div>
                        {action.is_builtin !== 1 && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDelete(action.id);
                            }}
                            aria-label={t("notes.context.delete")}
                            className={cn(
                              "p-1 rounded-md shrink-0",
                              "text-secondary/0 group-hover:text-secondary/70",
                              "hover:text-red/60! hover:bg-red-solid/5",
                              "active:bg-red-solid/8",
                              "transition-all duration-150"
                            )}
                          >
                            <Trash2 size={11} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Right panel — editor */}
          <div className="flex-1 flex flex-col min-w-0">
            {showEditor ? (
              <>
                {/* Editor header — pe-12 clears the dialog close X button */}
                <div className="flex items-center justify-between ps-5 pe-12 pt-4 pb-3 border-b border-default/70">
                  <span className="text-xs font-medium text-secondary/70">
                    {isTemplate
                      ? t(
                          isCreating
                            ? "notes.templates.addTemplate"
                            : "notes.templates.editTemplate"
                        )
                      : t(isCreating ? "notes.actions.addAction" : "notes.actions.editAction")}
                  </span>
                  <div className="flex items-center gap-2">
                    {isCreating && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setIsCreating(false);
                          resetForm();
                          // Re-select the first item if available
                          if (items.length > 0) handleSelectAction(items[0]);
                        }}
                        disabled={isSaving}
                        className="h-7 text-xs"
                      >
                        {t("notes.actions.cancel")}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      onClick={handleSave}
                      disabled={isSaving || !canSave || !hasUnsavedChanges}
                      className="h-7 text-xs"
                    >
                      {isSaving ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : isCreating ? (
                        t("notes.actions.save")
                      ) : (
                        t("notes.actions.update")
                      )}
                    </Button>
                  </div>
                </div>

                {/* Editor form */}
                <div className="flex flex-1 flex-col overflow-y-auto px-5 py-4 space-y-3">
                  {isTemplate &&
                    (isCreating ? (
                      <p className="text-xs text-secondary/70">
                        {t("notes.templates.saveBeforeDefault")}
                      </p>
                    ) : (
                      <div className="flex items-center justify-between gap-3">
                        <div className="space-y-1">
                          <p className="text-xs font-medium">{t("notes.templates.defaultLabel")}</p>
                          <p className="text-xs text-secondary/70">
                            {t("notes.templates.defaultHint")}
                          </p>
                        </div>
                        <Toggle
                          ariaLabel={t("notes.templates.defaultLabel")}
                          checked={
                            !!selectedAction &&
                            selectedAction.client_id === defaultTemplate?.client_id
                          }
                          onChange={handleDefaultChange}
                          disabled={
                            isSaving ||
                            !selectedAction ||
                            (selectedAction.translation_key === GENERATE_NOTES_KEY &&
                              selectedAction.client_id === defaultTemplate?.client_id)
                          }
                        />
                      </div>
                    ))}
                  <Input
                    dir="auto"
                    ref={nameInputRef}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t(
                      isTemplate
                        ? "notes.templates.namePlaceholder"
                        : "notes.actions.namePlaceholder"
                    )}
                    maxLength={NOTE_ACTION_LIMITS.name}
                    disabled={isSaving}
                    className="h-9"
                  />
                  <Input
                    dir="auto"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder={t("notes.actions.descriptionPlaceholder")}
                    maxLength={NOTE_ACTION_LIMITS.description}
                    disabled={isSaving}
                    className="h-9"
                  />

                  <p className="text-xs text-secondary/70">
                    {t(
                      isTemplate
                        ? "notes.templates.outputHint"
                        : selectedAction?.output === "summary"
                          ? "notes.actions.output.summaryHint"
                          : "notes.actions.output.chatHint"
                    )}
                  </p>

                  {/* Prompt — a template's context, or what an action does */}
                  <div className="flex flex-col flex-1 space-y-1.5">
                    <label className="text-xs font-medium text-primary/50">
                      {t(isTemplate ? "notes.templates.contextLabel" : "notes.actions.promptLabel")}
                    </label>
                    <textarea
                      dir="auto"
                      value={prompt}
                      onChange={(e) => setPrompt(e.target.value)}
                      placeholder={t(
                        isTemplate
                          ? "notes.templates.contextPlaceholder"
                          : "notes.actions.promptPlaceholder"
                      )}
                      maxLength={NOTE_ACTION_LIMITS.prompt}
                      disabled={isSaving}
                      className={cn(TEXTAREA_CLASS, "flex-1", isTemplate ? "min-h-24" : "min-h-50")}
                    />
                  </div>

                  {isTemplate && (
                    <div className="space-y-2">
                      <label className="text-xs font-medium text-primary/50">
                        {t("notes.templates.sectionsLabel")}
                      </label>
                      {sections.length === 0 && (
                        <p className="text-xs text-secondary/70">
                          {t("notes.templates.noSectionsHint")}
                        </p>
                      )}
                      {sections.map((section, index) => (
                        <div
                          key={section.key}
                          className="flex gap-2 rounded border border-default/70 p-2 dark:border-default/60"
                        >
                          <div className="flex-1 min-w-0 space-y-1.5">
                            <Input
                              dir="auto"
                              value={section.heading}
                              onChange={(e) =>
                                updateSection(section.key, { heading: e.target.value })
                              }
                              placeholder={t("notes.templates.sectionHeadingPlaceholder")}
                              maxLength={NOTE_ACTION_LIMITS.heading}
                              disabled={isSaving}
                              className="h-8"
                            />
                            <textarea
                              dir="auto"
                              rows={2}
                              value={section.instruction}
                              onChange={(e) =>
                                updateSection(section.key, { instruction: e.target.value })
                              }
                              placeholder={t("notes.templates.sectionInstructionPlaceholder")}
                              maxLength={NOTE_ACTION_LIMITS.instruction}
                              disabled={isSaving}
                              className={cn(TEXTAREA_CLASS, "py-2")}
                            />
                          </div>
                          <div className="flex flex-col gap-0.5">
                            <button
                              type="button"
                              onClick={() => moveSection(index, -1)}
                              disabled={isSaving || index === 0}
                              aria-label={t("notes.templates.moveSectionUp")}
                              className={ICON_BUTTON_CLASS}
                            >
                              <ChevronUp size={12} />
                            </button>
                            <button
                              type="button"
                              onClick={() => moveSection(index, 1)}
                              disabled={isSaving || index === sections.length - 1}
                              aria-label={t("notes.templates.moveSectionDown")}
                              className={ICON_BUTTON_CLASS}
                            >
                              <ChevronDown size={12} />
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setSections((current) =>
                                  current.filter((s) => s.key !== section.key)
                                )
                              }
                              disabled={isSaving}
                              aria-label={t("notes.templates.removeSection")}
                              className={ICON_BUTTON_CLASS}
                            >
                              <X size={12} />
                            </button>
                          </div>
                        </div>
                      ))}
                      <Button
                        variant="outline-flat"
                        size="sm"
                        onClick={() =>
                          setSections((current) => [
                            ...current,
                            { heading: "", instruction: "", key: crypto.randomUUID() },
                          ])
                        }
                        disabled={isSaving || sections.length >= NOTE_ACTION_LIMITS.sections}
                        className="h-7 text-xs gap-1.5"
                      >
                        <Plus size={12} />
                        {t("notes.templates.addSection")}
                      </Button>
                    </div>
                  )}
                </div>
              </>
            ) : (
              /* Empty state — nothing selected */
              <div className="flex-1 flex flex-col items-center justify-center text-center px-8">
                <div className="w-10 h-10 rounded-xl bg-accent-solid/5 dark:bg-accent-solid/8 flex items-center justify-center mb-3">
                  <Sparkles size={18} className="text-accent-solid/30" />
                </div>
                <p className="text-sm font-medium text-primary/45 mb-1">
                  {t(
                    isTemplate
                      ? "notes.templates.emptyEditorTitle"
                      : "notes.actions.emptyEditorTitle"
                  )}
                </p>
                <p className="text-xs text-secondary/70 mb-4 max-w-52 leading-relaxed">
                  {t(
                    isTemplate
                      ? "notes.templates.emptyEditorDescription"
                      : "notes.actions.emptyEditorDescription"
                  )}
                </p>
                <Button
                  variant="outline-flat"
                  size="sm"
                  onClick={handleNewAction}
                  className="h-7 text-xs gap-1.5"
                >
                  <Plus size={12} />
                  {t(isTemplate ? "notes.templates.addTemplate" : "notes.actions.addAction")}
                </Button>
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
