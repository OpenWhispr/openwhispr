import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
} from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { Info, Pencil, Plus, Trash2, Wand2 } from "./icons";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "./ui/BidiInterpolatedText";
import { Button } from "./ui/button";
import { CopyableCommand } from "./ui/CopyableCommand";
import { InfoBox } from "./ui/InfoBox";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Textarea } from "./ui/textarea";
import { Toggle } from "./ui/toggle";
import { HotkeyListInput } from "./ui/HotkeyListInput";
import WaylandShortcutSetupInfo from "./ui/WaylandShortcutSetupInfo";
import {
  AlertDialog,
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { PAGE_CONTENT_WIDTH_CLASS } from "./ui/pageWidth";
import { CARD_SURFACE_CLASS } from "./ui/surfaces";
import { cn } from "./lib/utils";
import { useDialogs } from "../hooks/useDialogs";
import { useHotkeyModeInfo } from "../hooks/useHotkeyModeInfo";
import { useToast } from "./ui/useToast";
import { hasEnabledAppRules } from "../config/toneStyle";
import { useSettingsStore } from "../stores/settingsStore";
import { useTransformModelIssue } from "../hooks/useTransformModelIssue";
import {
  MAX_CUSTOM_TRANSFORMS,
  MAX_TRANSFORM_INSTRUCTIONS_LENGTH,
  MAX_TRANSFORM_NAME_LENGTH,
  TRANSFORM_PRESETS,
  buildTransformBindCommand,
  buildTransformConflictSlots,
  createCustomTransformId,
  getTransformDisplayDescription,
  getTransformDisplayName,
} from "../helpers/transforms";
import { validateHotkeyForSlot, type LabeledHotkeySlot } from "../utils/hotkeyValidation";
import { formatHotkeyListLabel } from "../utils/hotkeys";
import { getCachedPlatform } from "../utils/platform";

interface TransformsViewProps {
  onOpenCleanupSettings: () => void;
  createRequest?: number;
  onCreateRequestHandled?: () => void;
}

interface TransformDraft {
  id: string;
  isNew: boolean;
  name: string;
  instructions: string;
  respectToneStyle: boolean;
  hotkey: string;
  presetId?: string;
}

const newDraft = (): TransformDraft => ({
  id: createCustomTransformId(),
  isNew: true,
  name: "",
  instructions: "",
  respectToneStyle: false,
  hotkey: "",
});

// The shortcut field records every key it hears. In a form, Tab has to move on and Esc to
// stop recording, or tabbing through would save Tab as the shortcut.
const releaseShortcutCapture = (event: KeyboardEvent<HTMLDivElement>) => {
  const field = event.target as HTMLElement;
  if (event.ctrlKey || event.metaKey || event.altKey || !field.dataset.capturing) return;
  if (event.key !== "Tab" && event.key !== "Escape") return;
  event.stopPropagation();
  if (event.key === "Escape") field.blur();
};

// The field redraws as it loses focus, and Radix answers that by focusing the dialog
// instead of the control that was clicked or tabbed to.
const keepNextFocus = ({ relatedTarget }: FocusEvent<HTMLDivElement>) => {
  if (relatedTarget instanceof HTMLElement) setTimeout(() => relatedTarget.focus());
};

export default function TransformsView({
  onOpenCleanupSettings,
  createRequest = 0,
  onCreateRequestHandled,
}: TransformsViewProps): ReactElement {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { alertDialog, showAlertDialog, hideAlertDialog } = useDialogs();
  const modelIssue = useTransformModelIssue();
  const {
    dictationKey,
    meetingKey,
    voiceAgentKey,
    translationKey,
    customTransforms,
    transformHotkeys,
    followsToneStyle,
    useCleanupModel,
    addCustomTransform,
    updateCustomTransform,
    deleteCustomTransform,
    setTransformHotkey,
  } = useSettingsStore(
    useShallow((s) => ({
      dictationKey: s.dictationKey,
      meetingKey: s.meetingKey,
      voiceAgentKey: s.voiceAgentKey,
      translationKey: s.translationKey,
      customTransforms: s.customTransforms,
      transformHotkeys: s.transformHotkeys,
      followsToneStyle: s.toneStyleEnabled || hasEnabledAppRules(s.appDictationRules),
      useCleanupModel: s.useCleanupModel,
      addCustomTransform: s.addCustomTransform,
      updateCustomTransform: s.updateCustomTransform,
      deleteCustomTransform: s.deleteCustomTransform,
      setTransformHotkey: s.setTransformHotkey,
    }))
  );
  const { isUsingHyprland, hyprlandConfigStatus, waylandXWaylandOnly } = useHotkeyModeInfo(
    "transforms",
    dictationKey
  );

  const [committingId, setCommittingId] = useState<string | null>(null);
  // Both dialogs keep their content while they close.
  const [editorOpen, setEditorOpen] = useState(false);
  const [editor, setEditor] = useState<TransformDraft>(newDraft);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState({ id: "", name: "" });
  const lastCreateRequest = useRef(0);
  const savingRef = useRef(false);
  const showWaylandManualSetup = getCachedPlatform() === "linux" && waylandXWaylandOnly;
  // With cleanup off, Settings shows the model while a shortcut (or Wayland D-Bus
  // compositor binding) can invoke a transform.
  const hasShortcut = Object.keys(transformHotkeys).length > 0;
  const hasTransformAccess = hasShortcut || (showWaylandManualSetup && customTransforms.length > 0);
  const atTransformCap = customTransforms.length >= MAX_CUSTOM_TRANSFORMS;
  const hasOwnText = !editor.presetId && Boolean(editor.name.trim() || editor.instructions.trim());

  const presetName = (preset: (typeof TRANSFORM_PRESETS)[number]) =>
    t(`transforms.presets.${preset.i18nKey}.name`, { defaultValue: preset.defaultName });
  const applyPreset = (
    draft: TransformDraft,
    preset: (typeof TRANSFORM_PRESETS)[number]
  ): TransformDraft => ({
    ...draft,
    name: presetName(preset),
    instructions: preset.instructions,
    respectToneStyle: preset.respectToneStyle,
    presetId: preset.id,
  });

  const openEditor = (draft: TransformDraft) => {
    savingRef.current = false;
    setEditor(draft);
    setEditorOpen(true);
  };

  useEffect(() => {
    if (createRequest > lastCreateRequest.current) {
      openEditor(newDraft());
      onCreateRequestHandled?.();
    }
    lastCreateRequest.current = createRequest;
  }, [createRequest, onCreateRequestHandled]);

  const cards = useMemo(
    () =>
      customTransforms.map((item) => ({
        item,
        name: getTransformDisplayName(item.id, customTransforms, t),
        description: getTransformDisplayDescription(item, t),
        respectToneStyle: item.respectToneStyle === true,
      })),
    [customTransforms, t]
  );

  const validateHotkey = (hotkey: string) => {
    const otherTransformSlots: LabeledHotkeySlot[] = buildTransformConflictSlots(
      transformHotkeys,
      customTransforms,
      t,
      editor.id
    );
    return validateHotkeyForSlot(
      hotkey,
      {
        "settingsPage.general.hotkey.title": dictationKey,
        "settingsPage.general.meetingHotkey.title": meetingKey,
        "settingsPage.general.voiceAgentHotkey.title": voiceAgentKey,
        "settingsPage.general.translationHotkey.title": translationKey,
      },
      t,
      otherTransformSlots
    );
  };

  const commitHotkey = async (transformId: string, label: string, hotkey: string) => {
    setCommittingId(transformId);
    try {
      const result = await setTransformHotkey(transformId, hotkey, label);
      if (!result.success) {
        const clearing = hotkey.trim() === "";
        showAlertDialog({
          title: t(
            clearing
              ? "transforms.errors.removeShortcutTitle"
              : "hooks.hotkeyRegistration.titles.notRegistered"
          ),
          description:
            result.message ||
            t(
              clearing
                ? "transforms.errors.removeShortcutFailed"
                : "hooks.hotkeyRegistration.errors.failedToRegister"
            ),
        });
      }
      return result.success;
    } finally {
      setCommittingId(null);
    }
  };

  const handleSaveEditor = async (event: FormEvent | KeyboardEvent) => {
    event.preventDefault();
    const name = editor.name.trim();
    const instructions = editor.instructions.trim();
    if (!editorOpen || savingRef.current || !name || !instructions) return;

    savingRef.current = true;
    const { id, isNew, respectToneStyle, hotkey } = editor;
    // The shortcut goes first: if it can't be registered, the dialog stays open as it was.
    if (hotkey !== (transformHotkeys[id] ?? "") && !(await commitHotkey(id, name, hotkey))) {
      savingRef.current = false;
      return;
    }
    const matchedPreset =
      editor.presetId ??
      TRANSFORM_PRESETS.find(
        (preset) =>
          preset.instructions === instructions &&
          (name === presetName(preset) || name === preset.defaultName)
      )?.id;
    const transform = { name, instructions, respectToneStyle, presetId: matchedPreset };
    if (isNew) {
      const created = addCustomTransform({ id, ...transform });
      if (created) {
        toast({ title: t("transforms.toasts.created", { name }) });
      }
    } else {
      updateCustomTransform(id, transform);
      toast({ title: t("transforms.toasts.updated", { name }) });
    }
    setEditorOpen(false);
  };

  const handleConfirmDelete = async () => {
    setDeleteOpen(false);
    setCommittingId(deleteTarget.id);
    try {
      const result = await deleteCustomTransform(deleteTarget.id);
      if (!result.success) {
        showAlertDialog({
          title: t("transforms.errors.removeShortcutTitle"),
          description: result.message || t("transforms.errors.deleteFailed"),
        });
        return;
      }
      toast({ title: t("transforms.toasts.deleted", { name: deleteTarget.name }) });
    } finally {
      setCommittingId(null);
    }
  };

  const isBusy = committingId !== null;
  const instructionsLength = editor.instructions.length;

  return (
    <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 py-5 space-y-5")}>
      <div>
        <h2 className="text-base font-normal! tracking-normal! text-primary">
          {t("transforms.title")}
        </h2>
        <p className="mt-1 text-[13px] text-secondary">{t("transforms.description")}</p>
      </div>

      {isUsingHyprland && hyprlandConfigStatus && !hyprlandConfigStatus.canWrite && (
        <Alert>
          <Info className="h-4 w-4" />
          <AlertTitle>
            {t("settingsPage.general.hotkey.hyprlandConfigWriteWarningTitle")}
          </AlertTitle>
          <AlertDescription>
            <BidiInterpolatedText
              text={t("settingsPage.general.hotkey.hyprlandConfigWriteWarningDescription", {
                path: BIDI_VALUE_TOKEN,
              })}
              value={hyprlandConfigStatus.path}
            />
          </AlertDescription>
        </Alert>
      )}

      {showWaylandManualSetup && (
        <WaylandShortcutSetupInfo
          description={t("transforms.waylandBindDescription")}
          command={null}
          className=""
        />
      )}

      {modelIssue && hasTransformAccess && (
        <InfoBox variant="warning" className="flex items-center justify-between gap-4 p-3">
          <p className="text-[13px] text-primary">{t(modelIssue)}</p>
          <Button variant="outline" size="sm" className="shrink-0" onClick={onOpenCleanupSettings}>
            {t("transforms.configureModel")}
          </Button>
        </InfoBox>
      )}

      {cards.length === 0 ? (
        <div
          className={cn(
            CARD_SURFACE_CLASS,
            "flex flex-col items-center gap-4 rounded-xl px-6 py-8 text-center"
          )}
        >
          <span className="grid size-10 place-items-center rounded-full bg-surface-secondary text-brand-solid">
            <Wand2 size={18} />
          </span>
          <div className="space-y-1">
            <h3 className="text-sm font-medium! tracking-normal! text-primary">
              {t("transforms.empty.title")}
            </h3>
            <p className="max-w-sm text-xs text-secondary">{t("transforms.empty.description")}</p>
          </div>
          <Button size="sm" onClick={() => openEditor(newDraft())} className="gap-1.5">
            <Plus size={14} />
            {t("transforms.newTransform")}
          </Button>
          <div className="space-y-2 pt-1">
            <p className="text-[11px] font-medium text-secondary">
              {t("transforms.editor.templatesLabel")}
            </p>
            <div className="flex flex-wrap justify-center gap-1.5">
              {TRANSFORM_PRESETS.map((preset) => (
                <Button
                  key={preset.id}
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 rounded-full px-3 text-xs font-normal"
                  onClick={() => openEditor(applyPreset(newDraft(), preset))}
                >
                  {presetName(preset)}
                </Button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          {cards.map(({ item, name, description, respectToneStyle }) => {
            const hotkey = transformHotkeys[item.id] || "";
            return (
              <div
                key={item.id}
                className={cn(
                  CARD_SURFACE_CLASS,
                  "flex flex-col justify-between gap-4 rounded-xl p-4 shadow-sm"
                )}
              >
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <Wand2 size={14} className="shrink-0 text-brand-solid" />
                      <h3
                        dir="auto"
                        className="min-w-0 truncate text-[14px] font-medium! tracking-normal! text-primary"
                      >
                        {name}
                      </h3>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        disabled={isBusy}
                        aria-label={t("transforms.editAction", { name })}
                        onClick={() =>
                          openEditor({
                            id: item.id,
                            isNew: false,
                            name,
                            instructions: item.instructions,
                            respectToneStyle,
                            hotkey,
                            presetId: item.presetId,
                          })
                        }
                        className="grid size-6 place-items-center rounded-md text-primary/45 transition-colors hover:bg-text-primary/5 hover:text-primary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30 disabled:pointer-events-none disabled:opacity-50"
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        aria-label={t("transforms.deleteAction", { name })}
                        onClick={() => {
                          setDeleteTarget({ id: item.id, name });
                          setDeleteOpen(true);
                        }}
                        className="grid size-6 place-items-center rounded-md text-primary/45 transition-colors hover:bg-red-solid/10 hover:text-red focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30 disabled:pointer-events-none disabled:opacity-50"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  <p
                    dir="auto"
                    className="line-clamp-3 text-xs leading-relaxed text-secondary whitespace-pre-wrap break-words"
                  >
                    {description}
                  </p>
                </div>

                <div className="flex min-h-5 items-center justify-between gap-3 text-[11px] text-secondary">
                  {hotkey ? (
                    <kbd
                      dir="ltr"
                      className="truncate rounded-md border border-default bg-surface-secondary px-2 py-0.5 font-sans"
                    >
                      {formatHotkeyListLabel(hotkey)}
                    </kbd>
                  ) : (
                    <span>{!showWaylandManualSetup && t("transforms.noShortcut")}</span>
                  )}
                  {respectToneStyle && followsToneStyle && (
                    <span className="truncate">{t("transforms.usesToneStyle")}</span>
                  )}
                </div>
              </div>
            );
          })}

          {!atTransformCap && (
            <button
              type="button"
              onClick={() => openEditor(newDraft())}
              className="flex min-h-[136px] flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-default/80 bg-surface-secondary/30 p-5 text-center transition-colors hover:border-brand-solid/40 hover:bg-surface-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30"
            >
              <span className="grid size-8 place-items-center rounded-full bg-surface-primary text-brand-solid shadow-sm">
                <Plus size={16} />
              </span>
              <span className="text-[13px] font-medium text-primary">
                {t("transforms.newTransform")}
              </span>
              <span className="max-w-[220px] text-xs text-secondary">
                {t("transforms.newTransformDescription")}
              </span>
            </button>
          )}
        </div>
      )}

      {atTransformCap && (
        <p className="text-xs text-secondary">
          {t("transforms.limitReached", { max: MAX_CUSTOM_TRANSFORMS })}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-secondary">
        <span>{t("transforms.modelFootnote")}</span>
        {(useCleanupModel || hasTransformAccess) && (
          <button
            type="button"
            onClick={onOpenCleanupSettings}
            className="font-medium text-brand-solid hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30 rounded-sm"
          >
            {t("transforms.openModelSettings")}
          </button>
        )}
      </div>

      <Dialog open={editorOpen} onOpenChange={(open) => !isBusy && setEditorOpen(open)}>
        <DialogContent
          onEscapeKeyDown={(event) => {
            if (document.querySelector("[data-capturing]")) event.preventDefault();
          }}
          className="flex max-h-[calc(100vh-3rem)] w-[calc(100%-2rem)] max-w-xl flex-col gap-0 overflow-hidden p-0"
        >
          <DialogHeader className="shrink-0 border-b border-default/60 px-6 pb-4 pt-5 pe-14 text-start">
            <DialogTitle className="text-base">
              {t(editor.isNew ? "transforms.editor.createTitle" : "transforms.editor.editTitle")}
            </DialogTitle>
            <DialogDescription className="text-xs">
              {t("transforms.editor.description")}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveEditor} className="flex min-h-0 flex-1 flex-col">
            <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-6">
              {editor.isNew && (
                <div className="space-y-2.5">
                  <span className="block text-xs font-medium text-secondary">
                    {t("transforms.editor.templatesLabel")}
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {TRANSFORM_PRESETS.map((preset) => {
                      const active = editor.presetId === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          aria-pressed={active}
                          disabled={hasOwnText}
                          onClick={() => setEditor((draft) => applyPreset(draft, preset))}
                          className={cn(
                            "rounded-full border px-3 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30 disabled:pointer-events-none disabled:opacity-50",
                            active
                              ? "border-brand-solid/40 bg-brand-solid/10 text-brand-solid"
                              : "border-default bg-surface-secondary/40 text-secondary hover:border-default/90 hover:text-primary"
                          )}
                        >
                          {presetName(preset)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="space-y-2.5">
                <Label htmlFor="transform-name" className="block text-xs">
                  {t("transforms.editor.nameLabel")}
                </Label>
                <Input
                  id="transform-name"
                  dir="auto"
                  autoFocus
                  maxLength={MAX_TRANSFORM_NAME_LENGTH}
                  value={editor.name}
                  onChange={(e) =>
                    setEditor({ ...editor, name: e.target.value, presetId: undefined })
                  }
                  placeholder={t("transforms.editor.namePlaceholder")}
                  className="rounded-xl"
                />
              </div>

              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="transform-instructions" className="text-xs">
                    {t("transforms.editor.instructionsLabel")}
                  </Label>
                  {instructionsLength > 3000 && (
                    <span className="text-[11px] tabular-nums text-secondary">
                      {instructionsLength} / {MAX_TRANSFORM_INSTRUCTIONS_LENGTH}
                    </span>
                  )}
                </div>
                <Textarea
                  id="transform-instructions"
                  dir="auto"
                  rows={6}
                  maxLength={MAX_TRANSFORM_INSTRUCTIONS_LENGTH}
                  value={editor.instructions}
                  onChange={(e) =>
                    setEditor({ ...editor, instructions: e.target.value, presetId: undefined })
                  }
                  onKeyDown={(e) => {
                    if (
                      (e.metaKey || e.ctrlKey) &&
                      e.key === "Enter" &&
                      !e.repeat &&
                      !e.nativeEvent.isComposing
                    ) {
                      void handleSaveEditor(e);
                    }
                  }}
                  placeholder={t("transforms.editor.instructionsPlaceholder")}
                  className="block leading-relaxed"
                />
              </div>

              <div
                className="space-y-2.5"
                onKeyDownCapture={releaseShortcutCapture}
                onBlur={keepNextFocus}
              >
                <span className="block text-xs font-medium text-secondary dark:text-primary">
                  {t("transforms.shortcutLabel")}
                </span>
                <HotkeyListInput
                  ariaLabel={t("transforms.shortcutLabel")}
                  value={editor.hotkey}
                  onChange={(hotkey) => setEditor((draft) => ({ ...draft, hotkey }))}
                  onClear={() => setEditor((draft) => ({ ...draft, hotkey: "" }))}
                  validate={validateHotkey}
                  disabled={isBusy}
                  maxHotkeys={1}
                />
                {showWaylandManualSetup && (
                  <CopyableCommand command={buildTransformBindCommand(editor.id)} />
                )}
              </div>

              <div className="flex items-center justify-between gap-6 rounded-xl border border-default/70 bg-surface-secondary/40 px-4 py-3.5">
                <Label
                  htmlFor="transform-tone-style"
                  className="min-w-0 cursor-pointer space-y-1.5 leading-normal"
                >
                  <span className="block text-xs font-medium text-primary">
                    {t("transforms.editor.respectToneStyle")}
                  </span>
                  <span className="block text-xs font-normal text-secondary">
                    {t("transforms.editor.respectToneStyleDescription")}
                  </span>
                </Label>
                <Toggle
                  id="transform-tone-style"
                  ariaLabel={t("transforms.editor.respectToneStyle")}
                  checked={editor.respectToneStyle}
                  onChange={(checked) => setEditor({ ...editor, respectToneStyle: checked })}
                />
              </div>
            </div>

            <DialogFooter className="shrink-0 flex-row items-center justify-end gap-2 border-t border-default/60 bg-surface-secondary/40 px-6 py-3.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={isBusy}
                onClick={() => setEditorOpen(false)}
              >
                {t("common.cancel")}
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={isBusy || !editor.name.trim() || !editor.instructions.trim()}
              >
                {t(editor.isNew ? "common.create" : "common.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={t("transforms.deleteDialog.title", { name: deleteTarget.name })}
        description={t("transforms.deleteDialog.description")}
        confirmText={t("common.delete")}
        cancelText={t("common.cancel")}
        variant="destructive"
        onConfirm={() => void handleConfirmDelete()}
      />

      <AlertDialog
        open={alertDialog.open}
        onOpenChange={(open) => {
          if (!open) hideAlertDialog();
        }}
        title={alertDialog.title}
        description={alertDialog.description}
        onOk={hideAlertDialog}
      />
    </div>
  );
}
