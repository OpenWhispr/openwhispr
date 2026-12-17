import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { Info, Pencil, Plus, Trash2, Wand2 } from "./icons";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "./ui/BidiInterpolatedText";
import { Button } from "./ui/button";
import { Badge } from "./ui/badge";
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
import { useSettingsStore, type CustomTransform } from "../stores/settingsStore";
import { usePolicySnapshot } from "../hooks/usePolicy";
import { useManagedScopeResolution } from "../stores/enterpriseIdentityStore";
import {
  BUILT_IN_TRANSFORMS,
  MAX_CUSTOM_TRANSFORMS,
  MAX_TRANSFORM_INSTRUCTIONS_LENGTH,
  MAX_TRANSFORM_NAME_LENGTH,
  POLISH_TRANSFORM_ID,
  getTransformDisplayName,
} from "../helpers/transforms";
import { hasCleanupModelForTransforms } from "./toneStyle/dictationCleanup";
import { validateHotkeyForSlot, type LabeledHotkeySlot } from "../utils/hotkeyValidation";
import { getCachedPlatform } from "../utils/platform";

interface TransformsViewProps {
  onOpenCleanupSettings: () => void;
  createRequest?: number;
  onCreateRequestHandled?: () => void;
}

interface EditorState {
  mode: "create" | "edit";
  id?: string;
  name: string;
  instructions: string;
  respectToneStyle: boolean;
}

export default function TransformsView({
  onOpenCleanupSettings,
  createRequest = 0,
  onCreateRequestHandled,
}: TransformsViewProps): ReactElement {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { alertDialog, showAlertDialog, hideAlertDialog } = useDialogs();
  const policy = usePolicySnapshot();
  const {
    dictationKey,
    meetingKey,
    voiceAgentKey,
    translationKey,
    customTransforms,
    transformHotkeys,
    toneStyleEnabled,
    cleanupMode,
    cleanupCloudMode,
    cleanupProvider,
    cleanupModel,
    cleanupRemoteUrl,
    isSignedIn,
    enterpriseSetupMode,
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
      toneStyleEnabled: s.toneStyleEnabled,
      cleanupMode: s.cleanupMode,
      cleanupCloudMode: s.cleanupCloudMode,
      cleanupProvider: s.cleanupProvider,
      cleanupModel: s.cleanupModel,
      cleanupRemoteUrl: s.cleanupRemoteUrl,
      isSignedIn: s.isSignedIn,
      enterpriseSetupMode: s.enterpriseSetupMode,
      addCustomTransform: s.addCustomTransform,
      updateCustomTransform: s.updateCustomTransform,
      deleteCustomTransform: s.deleteCustomTransform,
      setTransformHotkey: s.setTransformHotkey,
    }))
  );
  const managedCleanup = useManagedScopeResolution("dictationCleanup", enterpriseSetupMode);
  const hasModel = useMemo(
    () => hasCleanupModelForTransforms(),
    // Re-evaluate whenever cleanup model / mode / provider / cloud / URL / policy / managed scope changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      policy,
      cleanupMode,
      cleanupCloudMode,
      cleanupProvider,
      cleanupModel,
      cleanupRemoteUrl,
      isSignedIn,
      enterpriseSetupMode,
      managedCleanup,
    ]
  );

  const { isUsingHyprland, hyprlandConfigStatus, waylandXWaylandOnly, compositorBindCommand } =
    useHotkeyModeInfo("transforms", dictationKey);

  const [committingId, setCommittingId] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CustomTransform | null>(null);
  const lastHandledCreateRequest = useRef(0);
  const atCustomCap = customTransforms.length >= MAX_CUSTOM_TRANSFORMS;

  useEffect(() => {
    if (createRequest > 0 && createRequest !== lastHandledCreateRequest.current) {
      lastHandledCreateRequest.current = createRequest;
      onCreateRequestHandled?.();
      if (!atCustomCap) {
        setEditor({
          mode: "create",
          name: "",
          instructions: "",
          respectToneStyle: false,
        });
      }
    }
  }, [atCustomCap, createRequest, onCreateRequestHandled]);

  const builtInCards = useMemo(
    () =>
      BUILT_IN_TRANSFORMS.map((item) => {
        const key = item.id === POLISH_TRANSFORM_ID ? "polish" : "promptEngineer";
        return {
          id: item.id,
          name: t(`transforms.builtIn.${key}.name`),
          description: t(`transforms.builtIn.${key}.description`),
          builtIn: true as const,
          respectToneStyle: item.respectToneStyle,
        };
      }),
    [t]
  );

  const allCards = useMemo(
    () => [
      ...builtInCards,
      ...customTransforms.map((item) => ({
        id: item.id,
        name: item.name,
        description: item.instructions,
        builtIn: false as const,
        respectToneStyle: item.respectToneStyle === true,
        custom: item,
      })),
    ],
    [builtInCards, customTransforms]
  );

  const makeValidate = (selfId: string) => (hotkey: string) => {
    const otherTransformSlots: LabeledHotkeySlot[] = Object.entries(transformHotkeys)
      .filter(([id, key]) => id !== selfId && Boolean(key))
      .map(([id, key]) => ({
        label: getTransformDisplayName(id, customTransforms, t),
        hotkey: key,
      }));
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
        showAlertDialog({
          title: t("hooks.hotkeyRegistration.titles.notRegistered"),
          description: result.message || t("hooks.hotkeyRegistration.errors.failedToRegister"),
        });
      }
      return result.success;
    } finally {
      setCommittingId(null);
    }
  };

  const handleSaveEditor = (event?: FormEvent) => {
    event?.preventDefault();
    if (!editor) return;
    const name = editor.name.trim();
    const instructions = editor.instructions.trim();
    if (!name || !instructions) return;

    if (editor.mode === "create") {
      if (atCustomCap) return;
      addCustomTransform({
        name,
        instructions,
        respectToneStyle: editor.respectToneStyle,
      });
      toast({ title: t("transforms.toasts.created", { name }) });
    } else if (editor.id) {
      updateCustomTransform(editor.id, {
        name,
        instructions,
        respectToneStyle: editor.respectToneStyle,
      });
      toast({ title: t("transforms.toasts.updated", { name }) });
    }
    setEditor(null);
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    setCommittingId(target.id);
    try {
      const result = await deleteCustomTransform(target.id);
      if (!result.success) {
        showAlertDialog({
          title: t("hooks.hotkeyRegistration.titles.notRegistered"),
          description: result.message || t("hooks.hotkeyRegistration.errors.couldNotRegister"),
        });
        return;
      }
      toast({ title: t("transforms.toasts.deleted", { name: target.name }) });
    } finally {
      setCommittingId(null);
    }
  };

  const isBusy = committingId !== null;
  const instructionsLength = editor?.instructions.length ?? 0;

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

      {getCachedPlatform() === "linux" && waylandXWaylandOnly && (
        <WaylandShortcutSetupInfo command={compositorBindCommand} />
      )}

      {!hasModel && (
        <InfoBox variant="warning" className="flex items-center justify-between gap-4 p-3">
          <p className="text-[13px] text-primary">{t("transforms.noModelNotice")}</p>
          <Button variant="outline" size="sm" className="shrink-0" onClick={onOpenCleanupSettings}>
            {t("transforms.configureModel")}
          </Button>
        </InfoBox>
      )}

      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        {allCards.map((card) => {
          const hotkey = transformHotkeys[card.id] || "";
          const customTransform = "custom" in card ? card.custom : null;
          return (
            <div
              key={card.id}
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
                      {card.name}
                    </h3>
                    <Badge
                      variant="outline"
                      className="shrink-0 px-1.5 py-0 text-[10px] font-normal"
                    >
                      {card.builtIn ? t("transforms.builtInBadge") : t("transforms.customBadge")}
                    </Badge>
                  </div>
                  {customTransform && (
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        disabled={isBusy}
                        aria-label={t("transforms.editAction", { name: card.name })}
                        onClick={() =>
                          setEditor({
                            mode: "edit",
                            id: card.id,
                            name: customTransform.name,
                            instructions: customTransform.instructions,
                            respectToneStyle: customTransform.respectToneStyle === true,
                          })
                        }
                        className="grid size-6 place-items-center rounded-md text-primary/45 transition-colors hover:bg-text-primary/5 hover:text-primary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30 disabled:pointer-events-none disabled:opacity-50"
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        aria-label={t("transforms.deleteAction", { name: card.name })}
                        onClick={() => setDeleteTarget(customTransform)}
                        className="grid size-6 place-items-center rounded-md text-primary/45 transition-colors hover:bg-red-solid/10 hover:text-red focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30 disabled:pointer-events-none disabled:opacity-50"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  )}
                </div>

                <p
                  dir="auto"
                  className="line-clamp-3 text-xs leading-relaxed text-secondary whitespace-pre-wrap"
                >
                  {card.description}
                </p>

                {card.respectToneStyle && toneStyleEnabled && (
                  <p className="text-[11px] text-secondary/80">{t("transforms.usesToneStyle")}</p>
                )}
              </div>

              <div className="space-y-1.5 border-t border-default/60 pt-3">
                <span className="block text-[11px] font-medium text-secondary">
                  {t("transforms.shortcutLabel")}
                </span>
                <HotkeyListInput
                  ariaLabel={t("transforms.shortcutAriaLabel", { name: card.name })}
                  value={hotkey}
                  onChange={(list) => commitHotkey(card.id, card.name, list)}
                  onClear={() => commitHotkey(card.id, card.name, "")}
                  validate={makeValidate(card.id)}
                  disabled={isBusy}
                  maxHotkeys={1}
                />
              </div>
            </div>
          );
        })}

        {!atCustomCap && (
          <button
            type="button"
            onClick={() =>
              setEditor({
                mode: "create",
                name: "",
                instructions: "",
                respectToneStyle: false,
              })
            }
            className="flex min-h-[168px] flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-default/80 bg-surface-secondary/30 p-5 text-center transition-colors hover:border-brand-solid/40 hover:bg-surface-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30"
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

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-secondary">
        <span>{t("transforms.modelFootnote")}</span>
        <button
          type="button"
          onClick={onOpenCleanupSettings}
          className="font-medium text-brand-solid hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30 rounded-sm"
        >
          {t("transforms.openModelSettings")}
        </button>
      </div>

      <Dialog
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open) setEditor(null);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {editor?.mode === "edit"
                ? t("transforms.editor.editTitle")
                : t("transforms.editor.createTitle")}
            </DialogTitle>
            <DialogDescription>{t("transforms.editor.description")}</DialogDescription>
          </DialogHeader>

          {editor && (
            <form onSubmit={handleSaveEditor} className="space-y-4 py-1">
              <div className="space-y-1.5">
                <Label htmlFor="transform-name">{t("transforms.editor.nameLabel")}</Label>
                <Input
                  id="transform-name"
                  dir="auto"
                  autoFocus
                  maxLength={MAX_TRANSFORM_NAME_LENGTH}
                  value={editor.name}
                  onChange={(e) => setEditor({ ...editor, name: e.target.value })}
                  placeholder={t("transforms.editor.namePlaceholder")}
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="transform-instructions">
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
                  rows={5}
                  maxLength={MAX_TRANSFORM_INSTRUCTIONS_LENGTH}
                  value={editor.instructions}
                  onChange={(e) => setEditor({ ...editor, instructions: e.target.value })}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      handleSaveEditor(e);
                    }
                  }}
                  placeholder={t("transforms.editor.instructionsPlaceholder")}
                />
              </div>

              <div className="flex items-center justify-between gap-3 rounded-lg border border-default/70 bg-surface-secondary/40 px-3 py-2.5">
                <Label htmlFor="transform-tone-style" className="min-w-0 cursor-pointer">
                  <span className="block text-xs font-medium text-primary">
                    {t("transforms.editor.respectToneStyle")}
                  </span>
                  <span className="block text-[11px] font-normal text-secondary">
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

              <DialogFooter>
                <Button type="button" variant="ghost" onClick={() => setEditor(null)}>
                  {t("common.cancel")}
                </Button>
                <Button type="submit" disabled={!editor.name.trim() || !editor.instructions.trim()}>
                  {editor.mode === "edit" ? t("common.save") : t("common.create")}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={t("transforms.deleteDialog.title", { name: deleteTarget?.name ?? "" })}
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
