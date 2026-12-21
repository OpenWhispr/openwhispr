import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronDown,
  Download,
  FileText,
  NotebookPen,
  PanelRight,
  Plus,
  Sparkles,
  SquareSparkle,
  Upload,
  Wand2,
} from "./icons";
import { Textarea } from "./ui/textarea";
import { Button } from "./ui/button";
import { PAGE_CONTENT_WIDTH_CLASS } from "./ui/pageWidth";
import { cn } from "./lib/utils";
import { CARD_SURFACE_CLASS } from "./ui/surfaces";
import { ConfirmDialog } from "./ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { useToast } from "./ui/useToast";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "./ui/tabs";
import SnippetsView from "./SnippetsView";
import DictionaryEmptyIllustration from "./DictionaryEmptyIllustration";
import { DictionaryListPicker } from "./dictionary/DictionaryListPicker";
import { DictionaryToolbar } from "./dictionary/DictionaryToolbar";
import { SnippetsToolbar } from "./dictionary/SnippetsToolbar";
import {
  DictionaryAddField,
  type AddTarget,
  type AddTargetOption,
} from "./dictionary/DictionaryAddField";
import { DictionaryWordList, type WordListSelection } from "./dictionary/DictionaryWordList";
import { useDictionaryActions } from "./dictionary/useDictionaryActions";
import { useDictionarySelection } from "./dictionary/useDictionarySelection";
import { SelectionActionBar } from "./dictionary/SelectionActionBar";
import { ShareWordsPopover } from "./dictionary/ShareWordsPopover";
import {
  SharedDictionaryLocked,
  SharedDictionaryUpsell,
  type LockedAccessState,
} from "./dictionary/SharedDictionaryLocked";
import { SharedListEmpty } from "./dictionary/SharedListEmpty";
import {
  allWordsArePersonal,
  buildPicker,
  defaultAddTarget,
  filterRows,
  resolveSharedAccessState,
  rowsForList,
  shareTargetsFor,
  SORT_LABEL_KEYS,
  type SortKey,
} from "./dictionary/dictionaryViewModel";
import { useListsOwnerRevision } from "../hooks/useListsOwnerRevision";
import {
  getSettings,
  selectPolicyEffectiveSettings,
  useSettingsStore,
} from "../stores/settingsStore";
import { useWorkspace } from "../hooks/useWorkspace";
import { useAuth } from "../hooks/useAuth";
import { useSharedDictionaryStore, type ListKey } from "../stores/sharedDictionaryStore";
import { useAgentName } from "../utils/agentName";
import { parseDictionaryImportText } from "../helpers/dictionaryImport";
import {
  DICTIONARY_MAX_WORDS,
  DICTIONARY_WORD_MAX_LENGTH,
  decodeDragonExport,
  parseDragonWordList,
  planDragonImport,
} from "../helpers/dragonImport";
import { dictionaryWordKey, getDictionaryHintTiers } from "../utils/snippets";
import {
  formatDictionaryPrompt,
  WHISPER_DECODER_PROMPT_CHARS,
  dictionaryReachesTranscriptionModel,
} from "../utils/dictionaryPromptCap";
import { getSherpaHotwordsScore, MAX_SHERPA_HOTWORDS } from "../utils/sherpaHotwords";
import { getParakeetModelInfo } from "../models/ModelRegistry";
import { workspaceCan } from "../lib/capabilities";
import { usePolicySnapshot } from "../hooks/usePolicy";
import { useOptionalAutoLearnCorrections } from "../hooks/autoLearnContext";
import { Toggle } from "./ui/toggle";
import { useManagedScopeResolution } from "../stores/enterpriseIdentityStore";
import { isOpenRouterEndpoint, resolveTranscriptionRoute } from "../helpers/transcriptionRoute";
import { MAX_CUSTOM_TRANSFORMS } from "../helpers/transforms";

const TransformsView = lazy(() => import("./TransformsView"));
const ToneStyleSection = lazy(() => import("./settings/ToneStyleSection"));

interface DragonImportScope {
  workspaceId: string | null;
  userId: string | null;
  isSignedIn: boolean;
}

interface DragonFile {
  scope: DragonImportScope;
  fileName: string;
  words: string[];
  unreadableLines: number;
  tooLong: number;
  propertiesIgnored: boolean;
}

// Read and parse error codes → copy. Anything else falls through to "generic".
const DRAGON_ERROR_KEYS: Record<string, string> = {
  EMPTY_FILE: "dictionary.dragonImport.error.emptyFile",
  UNSUPPORTED_XML: "dictionary.dragonImport.error.unsupportedXml",
  FILE_TOO_LARGE: "dictionary.dragonImport.error.fileTooLarge",
};

const SORT_STORAGE_KEY = "dictionarySort";
const ADD_TARGET_STORAGE_KEY = "dictionaryAddTarget";
// A burst of changes (a sync pass, a bulk action in the other window) rereads the mirror once.
const CHANGED_RELOAD_DELAY_MS = 250;

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Without storage the choice lasts for this visit only.
  }
}

function readSort(): SortKey {
  const stored = readStorage(SORT_STORAGE_KEY);
  return stored !== null && Object.hasOwn(SORT_LABEL_KEYS, stored) ? (stored as SortKey) : "az";
}

// The list last added to, and the workspace it was picked in: null (the
// workspace list) means a different list in every workspace, so it must never
// carry over to another one and share a word company-wide by accident.
interface RememberedTarget {
  workspaceId: string | null;
  target: AddTarget;
}

const isStringOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

// undefined when nothing valid is stored.
function readRememberedTarget(): RememberedTarget | undefined {
  const stored = readStorage(ADD_TARGET_STORAGE_KEY);
  if (stored === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(stored);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const { workspaceId, target } = parsed as Record<string, unknown>;
    return isStringOrNull(workspaceId) && isStringOrNull(target)
      ? { workspaceId, target }
      : undefined;
  } catch {
    return undefined;
  }
}

const isSharedList = (list: ListKey): boolean => list !== "all" && list !== "personal";
const sameWord = (left: string, right: string): boolean =>
  dictionaryWordKey(left) === dictionaryWordKey(right);

export type WritingTab = "dictionary" | "snippets" | "transforms" | "toneStyle";

interface DictionaryViewProps {
  // Opens Plans & Billing from a Shared list's upsell.
  onUpgrade: () => void;
  onOpenCleanupSettings?: () => void;
  requestedTab?: { id: number; tab: WritingTab } | null;
  onRequestedTabHandled?: () => void;
}

// Remounted when the personal lists start belonging to another account, which
// closes any open editor or selection; an edit from the old instance carries
// its owner and is refused.
export default function DictionaryView({
  onUpgrade,
  onOpenCleanupSettings,
  requestedTab,
  onRequestedTabHandled,
}: DictionaryViewProps): ReactElement {
  const listsOwner = useListsOwnerRevision();
  return (
    <DictionaryPage
      key={listsOwner}
      listsOwner={listsOwner}
      onUpgrade={onUpgrade}
      onOpenCleanupSettings={onOpenCleanupSettings}
      requestedTab={requestedTab}
      onRequestedTabHandled={onRequestedTabHandled}
    />
  );
}

function DictionaryPage({
  onUpgrade,
  onOpenCleanupSettings,
  requestedTab,
  onRequestedTabHandled,
  listsOwner,
}: DictionaryViewProps & { listsOwner: number }): ReactElement {
  const { t, i18n } = useTranslation();
  const customDictionary = useSettingsStore((settings) => settings.customDictionary);
  const updateStoredDictionary = useSettingsStore((settings) => settings.updateCustomDictionary);
  const snippets = useSettingsStore((settings) => settings.snippets);
  const customTransformCount = useSettingsStore((settings) => settings.customTransforms.length);
  const updateCustomDictionary = useCallback(
    (changes: { add?: string[]; remove?: string[] }): void =>
      updateStoredDictionary(changes, listsOwner),
    [updateStoredDictionary, listsOwner]
  );
  const { active: workspace } = useWorkspace();
  const { isSignedIn, user } = useAuth();
  const workspaceId = workspace?.id ?? null;
  const workspaceName = workspace?.name ?? "";
  const sharingScope = useMemo(
    () => ({ workspaceId, userId: user?.id ?? null, isSignedIn }),
    [workspaceId, user?.id, isSignedIn]
  );
  const currentSharingScope = useRef(sharingScope);
  currentSharingScope.current = sharingScope;
  const { agentName } = useAgentName();
  const { toast } = useToast();

  const status = useSharedDictionaryStore((state) => state.status);
  const snapshot = useSharedDictionaryStore((state) => state.snapshot);
  const movedPersonal = useSharedDictionaryStore((state) => state.movedPersonal);
  const storeSyncing = useSharedDictionaryStore((state) => state.syncing);
  const lastSyncedAt = useSharedDictionaryStore((state) => state.lastSyncedAt);
  const requestedList = useSharedDictionaryStore((state) => state.requestedList);

  const [tab, setTab] = useState<string>(requestedTab?.tab ?? "dictionary");
  const [list, setList] = useState<ListKey>(requestedList ?? "all");
  const [search, setSearch] = useState("");
  const [snippetSearch, setSnippetSearch] = useState("");
  const [createSnippetRequest, setCreateSnippetRequest] = useState(0);
  const [createTransformRequest, setCreateTransformRequest] = useState(0);
  const [sort, setSort] = useState<SortKey>(readSort);
  const [rememberedTarget, setRememberedTarget] = useState<RememberedTarget | undefined>(
    readRememberedTarget
  );
  // A target picked from the chip holds for the list (and workspace) it was picked on.
  const [pickedTarget, setPickedTarget] = useState<{
    list: ListKey;
    target: AddTarget;
    workspaceId: string | null;
  } | null>(null);
  const [bulkText, setBulkText] = useState("");
  const [showBulkImport, setShowBulkImport] = useState(false);
  const [importing, setImporting] = useState(false);
  const [hidingSelected, setHidingSelected] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  // The words the share popover is open for, and the control it opened from.
  const [shareRequest, setShareRequest] = useState<{
    words: string[];
    anchor: HTMLElement;
    scope: typeof sharingScope;
  } | null>(null);
  const liveShareRequest = shareRequest?.scope === sharingScope ? shareRequest : null;
  // Bottom padding the list keeps clear for the floating selection bar.
  const [selectionBarClearance, setSelectionBarClearance] = useState(56);
  // The list whose checkboxes show with nothing ticked yet ("Share from Personal").
  const [selectModeList, setSelectModeList] = useState<ListKey | null>(null);
  const addInputRef = useRef<HTMLInputElement>(null);
  const [dragonFile, setDragonFile] = useState<DragonFile | null>(null);
  const dragonPreview = useMemo(
    () =>
      dragonFile?.scope === sharingScope
        ? {
            ...dragonFile,
            total: dragonFile.words.length,
            ...planDragonImport(dragonFile.words, customDictionary),
          }
        : null,
    [dragonFile, customDictionary, sharingScope]
  );
  // Guards double-clicks: the handler reads stale closure state, so state
  // alone can't stop a second picker opening in the same frame.
  const dragonPickInFlight = useRef(false);
  const bulkImportChosen = useRef(false);
  const bulkTextareaRef = useRef<HTMLTextAreaElement>(null);

  const autoLearn = useOptionalAutoLearnCorrections();
  const autoPasteEnabled = useSettingsStore((s) => s.autoPasteEnabled ?? true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const getScrollElement = useCallback((): HTMLElement | null => scrollRef.current, []);

  // A window's snapshot only refreshes where the last sync pass ran, so the page
  // rereads the local mirror whenever it opens.
  useEffect(() => {
    void useSharedDictionaryStore.getState().reload();
  }, []);

  // The other window, or a sync pass, changed the mirror: reread it. Row keys
  // are stable across the reread, so the selection and an open editor survive.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const dispose = window.electronAPI?.onSyncEvent?.(({ name, payload }) => {
      if (name !== "shared-dictionary-changed") return;
      const changed = (payload as { workspaceId?: unknown } | undefined)?.workspaceId;
      const store = useSharedDictionaryStore.getState();
      if (changed !== undefined && changed !== store.workspaceId) return;
      clearTimeout(timer);
      timer = setTimeout(
        () => void useSharedDictionaryStore.getState().reload(),
        CHANGED_RELOAD_DELAY_MS
      );
    });
    return () => {
      clearTimeout(timer);
      dispose?.();
    };
  }, []);

  // The arrival toast's "View words" can ask for a list while the page is open,
  // even on the Snippets tab.
  useEffect(() => {
    if (!requestedList) return;
    setTab("dictionary");
    setList(requestedList);
    // A search left over from before would filter out the words it asked to show.
    setSearch("");
    useSharedDictionaryStore.getState().setRequestedList(null);
  }, [requestedList]);

  useEffect(() => {
    if (!requestedTab) return;
    setTab(requestedTab.tab);
    onRequestedTabHandled?.();
  }, [requestedTab, onRequestedTabHandled]);

  const access = resolveSharedAccessState({
    status,
    signedIn: isSignedIn,
    workspace,
    serverPaused: snapshot?.meta?.paused ?? null,
    hasWords:
      (snapshot?.entries.length ?? 0) > 0 ||
      (snapshot?.meta?.scopes ?? []).some((scope) => scope.word_count > 0),
  });

  // Where dictation posts when it uses a bring-your-own-key batch provider,
  // resolved the way dictation resolves it (audioManager.resolveBatchRoute).
  // OpenWhispr Cloud and managed workspaces get the dictionary their own way,
  // local Whisper as a prompt and measured sherpa models as hotwords.
  const policyState = usePolicySnapshot();
  const enterpriseTranscriptionSetupMode = useSettingsStore(
    (s) => s.enterpriseTranscriptionSetupMode
  );
  const personalDictation =
    useManagedScopeResolution("transcription", enterpriseTranscriptionSetupMode).kind === "manual";
  const remoteIgnoredTarget = useSettingsStore((settings) => {
    const s = selectPolicyEffectiveSettings(settings, policyState);
    if (s.useLocalWhisper || s.cloudTranscriptionMode === "openwhispr") return null;
    const route = resolveTranscriptionRoute({ settings: s });
    if (route.transport !== "http-batch") return null;
    if (dictionaryReachesTranscriptionModel(route.endpoint, { model: route.model ?? "" })) {
      return null;
    }
    if (isOpenRouterEndpoint(route.endpoint)) return "openrouter";
    return route.model ? `model:${route.model}` : null;
  });
  const remoteIgnoredNotice =
    personalDictation && remoteIgnoredTarget
      ? remoteIgnoredTarget === "openrouter"
        ? t("dictionary.openRouterIgnoredNotice")
        : t("dictionary.localModelIgnoredNotice", {
            model: remoteIgnoredTarget.slice("model:".length),
          })
      : null;
  // The local sherpa model dictation runs, the way audioManager picks it.
  const localSherpaModel = useSettingsStore((settings) => {
    const s = selectPolicyEffectiveSettings(settings, policyState);
    if (!s.useLocalWhisper) return null;
    if (s.localTranscriptionProvider === "nvidia") return s.parakeetModel || null;
    if (s.localTranscriptionProvider === "cohere") return s.cohereModel || null;
    return null;
  });
  let localSherpaNotice: string | null = null;
  if (personalDictation && localSherpaModel) {
    const model = getParakeetModelInfo(localSherpaModel)?.name ?? localSherpaModel;
    localSherpaNotice =
      getSherpaHotwordsScore(localSherpaModel) === null
        ? t("dictionary.localModelIgnoredNotice", { model })
        : t("dictionary.localModelHotwordsLimitNotice", { model, limit: MAX_SHERPA_HOTWORDS });
  }

  // Same membership rule as agentNameDictionaryChanges: a stored spelling that
  // differs only by case is still the agent name's entry, so keep it hidden.
  const userWords = useMemo(() => {
    const agentWord = agentName.trim().toLowerCase();
    return customDictionary.filter((word) => word.trim().toLowerCase() !== agentWord);
  }, [customDictionary, agentName]);

  const pickerEntries = useMemo(
    () => buildPicker({ personal: userWords, movedPersonal, snapshot, workspaceName, access, t }),
    [userWords, movedPersonal, snapshot, workspaceName, access, t]
  );

  const canManage = workspaceCan(workspace, "manage_billing");
  // Without the shared dictionary, All words would only repeat Personal, so the
  // page shows Personal alone, with no picker.
  const pickerShown = access !== "unavailable";
  // A list the member lost (a space they left) falls back to All words.
  const openList: ListKey = !pickerShown
    ? "personal"
    : pickerEntries.some((entry) => entry.key === list)
      ? list
      : "all";
  const openEntry = pickerEntries.find((entry) => entry.key === openList);
  const locked = isSharedList(openList) && access !== "available";
  const lockedAccess: LockedAccessState | null = locked && access !== "unavailable" ? access : null;
  const singleList = openList === "workspace" || openList.startsWith("space:");
  // A paused workspace keeps its words, so one of its lists opens dimmed and read-only;
  // every other locked list shows what Business gives instead.
  const readOnlyList = lockedAccess === "paused" && singleList;
  const scopes = snapshot?.meta?.scopes ?? [];

  // Sorted once per change to the list; a keystroke in the search only filters.
  const listRows = useMemo(
    () =>
      rowsForList(openList, {
        personal: userWords,
        movedPersonal,
        snapshot,
        workspaceName,
        currentUserId: user?.id ?? null,
        search: "",
        sort,
        access,
      }),
    [openList, userWords, movedPersonal, snapshot, workspaceName, user?.id, sort, access]
  );
  const rows = useMemo(() => filterRows(listRows, search), [listRows, search]);

  const selection = useDictionarySelection(rows, listRows);
  const { clear: clearTicked } = selection;
  // Hidden words can only be unhidden one by one, so that list has no checkboxes.
  const selectable = !locked && openList !== "hidden";
  const selectedRows = selectable ? selection.selectedRows : [];
  const selectedPersonal = selectedRows.filter((row) => row.kind === "personal");
  const selectedShared = selectedRows.filter((row) => row.kind === "shared");
  const selectMode = selectable && selectModeList === openList;
  const selectionActive = selectedRows.length > 0 || selectMode;

  const clearSelection = useCallback((): void => {
    clearTicked();
    setSelectModeList(null);
  }, [clearTicked]);

  useEffect(() => {
    clearTicked();
    setShareRequest(null);
    setSelectModeList((current) => (current === openList ? current : null));
  }, [openList, clearTicked]);

  useEffect(() => {
    setShareRequest(null);
    setDragonFile(null);
    clearSelection();
  }, [sharingScope, clearSelection]);

  // Esc clears from anywhere on the page. An open dialog or popover handles
  // Esc first and marks it handled, and a text field keeps it for itself.
  useEffect(() => {
    if (!selectionActive) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.("input, textarea, [contenteditable='true']")) return;
      clearSelection();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [selectionActive, clearSelection]);

  const shareOptions = useMemo(
    () =>
      liveShareRequest && snapshot?.meta
        ? shareTargetsFor(liveShareRequest.words, snapshot, workspaceName, t)
        : [],
    [liveShareRequest, snapshot, workspaceName, t]
  );
  const canShare = access === "available" && !!snapshot?.meta && snapshot.meta.scopes.length > 0;

  const addTargets = useMemo((): AddTargetOption[] => {
    const personal: AddTargetOption = {
      target: "personal",
      label: t("dictionary.shared.personal"),
    };
    if (access !== "available" || !snapshot?.meta) return [personal];
    const shared = shareTargetsFor([], snapshot, workspaceName, t);
    return [personal, ...shared.map(({ target, label }) => ({ target, label }))];
  }, [access, snapshot, workspaceName, t]);

  const isWritable = (target: AddTarget | undefined): target is AddTarget =>
    target !== undefined && addTargets.some((option) => option.target === target);
  // Another workspace's choice reads as nothing remembered, which is Personal.
  const lastUsed =
    rememberedTarget?.workspaceId === workspaceId ? rememberedTarget.target : undefined;
  const preferredTarget =
    pickedTarget?.list === openList && pickedTarget.workspaceId === workspaceId
      ? pickedTarget.target
      : defaultAddTarget(openList, isWritable(lastUsed) ? lastUsed : undefined);
  const addTarget: AddTarget = isWritable(preferredTarget) ? preferredTarget : "personal";

  const listLabel = (target: AddTarget): string =>
    addTargets.find((option) => option.target === target)?.label ?? t("dictionary.shared.personal");

  const rememberTarget = (target: AddTarget): void => {
    const remembered: RememberedTarget = { workspaceId, target };
    setRememberedTarget(remembered);
    writeStorage(ADD_TARGET_STORAGE_KEY, JSON.stringify(remembered));
  };

  // Length of the user's own part of the STT prompt (words + snippet triggers,
  // comma-joined). Team words are left out: members can't edit them, and they
  // are dropped first, so Whisper keeps the personal words at the prompt's tail.
  // A Chinese script bias adds ~21 chars on top for zh-CN / zh-TW users.
  const promptChars = useMemo(
    () =>
      formatDictionaryPrompt([getDictionaryHintTiers({ customDictionary, snippets })[0]], Infinity)
        .length,
    [customDictionary, snippets]
  );

  const pendingImportCount = useMemo(() => parseDictionaryImportText(bulkText).length, [bulkText]);

  const actions = useDictionaryActions({
    workspaceId,
    workspaceName,
    customDictionary,
    userWords,
    agentName,
    updateCustomDictionary,
    movedPersonal,
    snapshot,
    access,
    listLabel,
  });
  const { visiblePersonal } = actions;

  const addWords = (text: string): Promise<boolean> => {
    rememberTarget(addTarget);
    return actions.addWords(text, addTarget);
  };

  const handleImport = async (): Promise<void> => {
    if (importing) return;
    setImporting(true);
    try {
      if (await addWords(bulkText)) {
        setBulkText("");
        setShowBulkImport(false);
      }
    } finally {
      setImporting(false);
    }
  };

  const handleDragonImport = useCallback(async (): Promise<void> => {
    if (dragonPickInFlight.current) return;
    dragonPickInFlight.current = true;
    const importScope = currentSharingScope.current;
    const showError = (code?: string): void => {
      toast({
        title: t("dictionary.dragonImport.failedTitle"),
        description: t(DRAGON_ERROR_KEYS[code ?? ""] ?? "dictionary.dragonImport.error.generic"),
        variant: "destructive",
      });
    };
    try {
      const result = await window.electronAPI?.dragonImportPickFile?.();
      if (importScope !== currentSharingScope.current) return;
      if (!result || result.canceled) return;
      if (!result.success || !result.bytes) {
        showError(result.error);
        return;
      }
      const parsed = parseDragonWordList(decodeDragonExport(result.bytes).text);
      if (parsed.ok === false) {
        showError(parsed.error.code);
        return;
      }
      const countWarnings = (...codes: string[]): number =>
        parsed.warnings.filter((w) => codes.includes(w.code)).length;
      setDragonFile({
        scope: importScope,
        fileName: result.fileName ?? "",
        words: parsed.words,
        unreadableLines: countWarnings("AMBIGUOUS_BACKSLASH", "UNREADABLE_CHARACTERS"),
        tooLong: countWarnings("TOO_LONG"),
        propertiesIgnored: countWarnings("XML_PROPERTIES_IGNORED") > 0,
      });
    } catch {
      if (importScope === currentSharingScope.current) showError();
    } finally {
      dragonPickInFlight.current = false;
    }
  }, [toast, t]);

  const confirmDragonImport = useCallback((): void => {
    if (!dragonPreview || dragonPreview.scope !== currentSharingScope.current) return;
    // A sync broadcast may update the store before React renders the new preview.
    const { add } = planDragonImport(dragonPreview.add, getSettings().customDictionary);
    if (add.length === 0) return;
    updateCustomDictionary({ add });
    toast({ title: t("dictionary.dragonImport.done", { count: add.length }) });
  }, [dragonPreview, updateCustomDictionary, toast, t]);

  // All in the description, not children: with children the dialog leaves
  // focus on Cancel, and Enter would dismiss instead of import.
  const dragonDescription = useMemo(() => {
    if (!dragonPreview) return null;
    const { add, skippedExisting, overLimit, unreadableLines, tooLong } = dragonPreview;
    const sentences = [
      t("dictionary.dragonImport.found", {
        count: dragonPreview.total,
        fileName: dragonPreview.fileName,
      }),
    ];
    if (skippedExisting > 0) {
      sentences.push(
        add.length === 0 && overLimit === 0
          ? t("dictionary.dragonImport.nothingNew")
          : t("dictionary.dragonImport.alreadyPresent", { count: skippedExisting })
      );
    }
    if (overLimit > 0) {
      sentences.push(
        t("dictionary.dragonImport.overLimit", {
          count: overLimit,
          max: DICTIONARY_MAX_WORDS.toLocaleString(i18n.language),
        })
      );
    }
    const notes = [
      unreadableLines > 0 && t("dictionary.dragonImport.unreadable", { count: unreadableLines }),
      tooLong > 0 &&
        t("dictionary.dragonImport.tooLong", { count: tooLong, max: DICTIONARY_WORD_MAX_LENGTH }),
      dragonPreview.propertiesIgnored && t("dictionary.dragonImport.propertiesIgnored"),
    ].filter(Boolean);
    return (
      <>
        {sentences.join(" ")}
        {notes.length > 0 && (
          <span className="mt-2 block text-xs text-primary/45">{notes.join(" ")}</span>
        )}
      </>
    );
  }, [dragonPreview, t, i18n.language]);

  const renderImportMenu = (trigger: ReactNode, align: "start" | "end"): ReactNode => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        onCloseAutoFocus={(event) => {
          // The menu's focus trap is still up when the bulk-import box mounts,
          // so its autoFocus is lost; focus it here instead of the trigger.
          if (!bulkImportChosen.current) return;
          bulkImportChosen.current = false;
          event.preventDefault();
          bulkTextareaRef.current?.focus();
        }}
      >
        <DropdownMenuItem
          className="gap-2.5"
          onSelect={() => {
            bulkImportChosen.current = true;
            setShowBulkImport(true);
          }}
        >
          <Upload size={14} className="shrink-0 opacity-70" />
          {t("dictionary.importList")}
        </DropdownMenuItem>
        <DropdownMenuItem className="gap-2.5" onSelect={handleDragonImport}>
          <FileText size={14} className="shrink-0 opacity-70" />
          {t("dictionary.importFromDragon")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const wordListSelection: WordListSelection | undefined = selectable
    ? {
        isSelected: selection.isSelected,
        active: selectionActive,
        onToggle: (row, extend) => selection.toggle(row.key, extend),
        onSelectAll: selection.selectAll,
        onClear: clearSelection,
      }
    : undefined;

  // Delete only removes personal words, so the shared ones stay selected for
  // their own actions; the deleted rows leave the selection as they leave the list.
  const deleteSelectedPersonal = (): void => {
    actions.deletePersonalWords(selectedPersonal.map((row) => row.word));
    if (selectedShared.length === 0) clearSelection();
  };

  const hideSelected = async (): Promise<void> => {
    if (hidingSelected) return;
    setHidingSelected(true);
    try {
      if (await actions.setRowsHidden(selectedShared, true)) clearSelection();
    } finally {
      setHidingSelected(false);
    }
  };

  const shareRequested = async (
    targets: Parameters<typeof actions.shareWords>[1]
  ): Promise<void> => {
    // A confirmation retained by the popover must not cross account/workspace changes,
    // including the render before the effect clears the pending request.
    if (!liveShareRequest || liveShareRequest.scope !== currentSharingScope.current) return;
    const shared = await actions.shareWords(liveShareRequest.words, targets);
    if (liveShareRequest.scope !== currentSharingScope.current) return;
    setShareRequest(null);
    // Words that didn't go stay selected, so sharing them again is one click.
    if (shared) clearSelection();
  };

  const selectList = (next: ListKey): void => {
    setList(next);
    setSearch("");
  };

  const personalView = openList === "all" || openList === "personal";
  // Where a list holds only personal words (Personal, or All words without any
  // shared ones), it gets Personal's Clear all and Export.
  const personalOnlyList =
    openList === "personal" || (openList === "all" && allWordsArePersonal(snapshot, access));
  const listIsEmpty = listRows.length === 0;
  const openScope = singleList
    ? snapshot?.meta?.scopes.find(
        (scope) =>
          scope.space_id === (openList === "workspace" ? null : openList.slice("space:".length))
      )
    : undefined;
  // Hidden words still belong to the list, so it only counts as empty with none at all.
  const openListHasEntries =
    openScope !== undefined &&
    (snapshot?.entries ?? []).some((entry) => entry.spaceId === openScope.space_id);
  const readOnlyTarget: AddTargetOption | null =
    readOnlyList && openScope
      ? { target: openScope.space_id, label: openEntry?.label ?? "" }
      : null;
  const headerDetail = openScope
    ? t("dictionary.shared.memberCount", { count: openScope.member_count })
    : String(rows.length);

  // The dialog animates out after the request clears, so it keeps showing the last text.
  const lastDeleteDialog = useRef({ title: "", description: "" });
  if (actions.deleteTitle !== null && actions.deleteDescription !== null) {
    lastDeleteDialog.current = {
      title: actions.deleteTitle,
      description: actions.deleteDescription,
    };
  }

  const emptyPersonalState = (
    <div className="flex min-h-64 items-start px-6 py-6">
      <div className="relative z-10 w-full min-w-0 md:w-3/5">
        <h2 className="text-xl font-normal text-primary">{t("dictionary.emptyTitle")}</h2>
        <p className="mt-3 max-w-xl text-base leading-relaxed text-primary/50 dark:text-primary/65">
          {t("dictionary.emptyDescription", { agentName })}
        </p>
        <Button className="mt-6 px-5 font-normal" onClick={() => addInputRef.current?.focus()}>
          <Plus size={16} />
          {t("dictionary.addFirstWord")}
        </Button>
      </div>
      <DictionaryEmptyIllustration variant="dictionary" />
    </div>
  );

  const importIntoOpenList = (): void => {
    if (openScope) setPickedTarget({ list: openList, target: openScope.space_id, workspaceId });
    setShowBulkImport(true);
  };

  const listCard =
    !locked && singleList && listIsEmpty && openScope && !openListHasEntries ? (
      <SharedListEmpty
        listName={openEntry?.label ?? ""}
        memberCount={openScope.member_count}
        onImport={importIntoOpenList}
        onShareFromPersonal={() => {
          selectList("personal");
          setSelectModeList("personal");
        }}
      />
    ) : personalView && listIsEmpty ? (
      <div
        className={cn(
          CARD_SURFACE_CLASS,
          "relative overflow-hidden rounded-3xl shadow-sm dark:bg-surface-secondary"
        )}
      >
        {emptyPersonalState}
      </div>
    ) : (
      <div
        className={cn(
          CARD_SURFACE_CLASS,
          "rounded-lg px-4 py-3 shadow-sm",
          readOnlyList && "opacity-60"
        )}
        style={selectionActive ? { paddingBottom: selectionBarClearance } : undefined}
      >
        <div className="flex items-center justify-between gap-3 border-b border-dashed border-text-primary/10 pb-2">
          <h3 dir="auto" className="truncate text-[11px] font-semibold text-primary/45">
            {openEntry?.label} · {headerDetail}
          </h3>
          <div className="flex shrink-0 items-center gap-3">
            {personalOnlyList && visiblePersonal.length > 0 && (
              <>
                <button
                  onClick={() => setConfirmClear(true)}
                  aria-label={t("dictionary.clearAll")}
                  className="text-[11px] text-primary/45 transition-colors hover:text-red/70"
                >
                  {t("dictionary.clearAll")}
                </button>
                <button
                  onClick={() => void actions.exportPersonal()}
                  aria-label={t("dictionary.exportDictionary")}
                  className="text-primary/45 transition-colors hover:text-primary/60"
                >
                  <Download size={12} />
                </button>
              </>
            )}
            <span className="text-[10px] text-primary/40">{t(SORT_LABEL_KEYS[sort])}</span>
          </div>
        </div>
        {rows.length === 0 ? (
          <p dir="auto" className="py-6 text-center text-xs text-primary/45">
            {!listIsEmpty
              ? t("dictionary.shared.noMatches", { query: search.trim() })
              : openListHasEntries
                ? t("dictionary.shared.allHiddenList", { list: openEntry?.label ?? "" })
                : t("dictionary.shared.emptyList", { list: openEntry?.label ?? "" })}
          </p>
        ) : (
          <DictionaryWordList
            rows={rows}
            hiddenList={openList === "hidden"}
            onEdit={actions.editRow}
            onDelete={(row) => actions.deletePersonalWords([row.word])}
            onHide={(row) => void actions.hideRow(row)}
            onUnhide={(row) => void actions.setRowsHidden([row], false)}
            onDeleteForEveryone={(row) => actions.requestDeleteForEveryone([row])}
            onShare={
              canShare
                ? (row, anchor) =>
                    setShareRequest({ words: [row.word], anchor, scope: sharingScope })
                : undefined
            }
            selection={wordListSelection}
            readOnly={readOnlyList}
            getScrollElement={getScrollElement}
          />
        )}
      </div>
    );

  return (
    <Tabs
      dir={i18n.dir()}
      value={tab}
      onValueChange={setTab}
      className="@container/dictionary flex flex-col h-full"
    >
      <ConfirmDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title={t("dictionary.clearTitle")}
        description={t("dictionary.clearDescription")}
        confirmText={t("dictionary.clearAll")}
        cancelText={t("common.cancel")}
        onConfirm={actions.clearPersonal}
        variant="destructive"
      />
      <ConfirmDialog
        open={actions.deleteTitle !== null}
        onOpenChange={(open) => {
          if (!open) actions.cancelDelete();
        }}
        title={actions.deleteTitle ?? lastDeleteDialog.current.title}
        description={actions.deleteDescription ?? lastDeleteDialog.current.description}
        confirmText={t("dictionary.shared.actions.deleteForEveryone")}
        cancelText={t("common.cancel")}
        onConfirm={actions.confirmDelete}
        variant="destructive"
      />

      <ConfirmDialog
        open={dragonPreview !== null}
        onOpenChange={(open) => {
          if (!open) setDragonFile(null);
        }}
        title={t("dictionary.dragonImport.title")}
        description={dragonDescription}
        confirmText={t("dictionary.dragonImport.confirm", {
          count: dragonPreview?.add.length ?? 0,
        })}
        cancelText={t("common.cancel")}
        confirmDisabled={!dragonPreview || dragonPreview.add.length === 0}
        onConfirm={confirmDragonImport}
      />

      <ShareWordsPopover
        open={liveShareRequest !== null}
        onOpenChange={(open) => {
          if (!open) setShareRequest(null);
        }}
        anchor={liveShareRequest?.anchor ?? null}
        words={liveShareRequest?.words ?? []}
        targets={shareOptions}
        onShare={shareRequested}
      />

      <div
        className={cn(
          PAGE_CONTENT_WIDTH_CLASS,
          "flex flex-col items-stretch justify-between gap-3 px-6 pt-6 @[880px]/dictionary:flex-row @[880px]/dictionary:flex-wrap @[880px]/dictionary:items-center"
        )}
      >
        <TabsList
          variant="pill"
          className="shrink-0 self-start justify-start overflow-x-auto max-w-full"
        >
          <TabsTrigger value="dictionary" variant="pill" className="shrink-0">
            <NotebookPen size={16} />
            {t("dictionary.tabDictionary")}
          </TabsTrigger>
          <TabsTrigger value="snippets" variant="pill" className="shrink-0">
            <PanelRight size={16} />
            {t("dictionary.tabSnippets")}
          </TabsTrigger>
          <TabsTrigger value="transforms" variant="pill" className="shrink-0">
            <Wand2 size={16} />
            {t("writing.tabs.transforms")}
          </TabsTrigger>
          <TabsTrigger value="toneStyle" variant="pill" className="shrink-0">
            <SquareSparkle size={16} />
            {t("writing.tabs.toneStyle")}
          </TabsTrigger>
        </TabsList>
        {tab === "dictionary" && (
          <DictionaryToolbar
            listPicker={
              pickerShown ? (
                <DictionaryListPicker
                  entries={pickerEntries}
                  selected={openList}
                  onSelect={selectList}
                />
              ) : undefined
            }
            search={search}
            onSearchChange={setSearch}
            sort={sort}
            onSortChange={(next) => {
              setSort(next);
              writeStorage(SORT_STORAGE_KEY, next);
            }}
            showSync={isSignedIn}
            syncing={storeSyncing || actions.syncing}
            lastSyncedAt={lastSyncedAt}
            onSync={() => void actions.sync()}
          />
        )}
        {tab === "snippets" && snippets.length > 0 && (
          <SnippetsToolbar
            search={snippetSearch}
            onSearchChange={setSnippetSearch}
            onNewSnippet={() => setCreateSnippetRequest((count) => count + 1)}
          />
        )}
        {tab === "transforms" &&
          customTransformCount > 0 &&
          customTransformCount < MAX_CUSTOM_TRANSFORMS && (
            <div className="flex min-w-0 items-center justify-end">
              <Button
                size="sm"
                onClick={() => setCreateTransformRequest((count) => count + 1)}
                className="h-8 gap-1.5 px-3.5 text-xs"
              >
                <Plus size={14} />
                {t("transforms.newTransform")}
              </Button>
            </div>
          )}
      </div>

      <TabsContent
        ref={scrollRef}
        value="dictionary"
        className="flex-1 min-h-0 mt-0 overflow-y-auto"
      >
        <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 py-5")}>
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            {lockedAccess && !readOnlyList ? (
              <SharedDictionaryLocked
                access={lockedAccess}
                workspaceName={workspaceName}
                scopes={scopes}
                canManage={canManage}
                onUpgrade={onUpgrade}
              />
            ) : (
              <>
                {lockedAccess && (
                  <SharedDictionaryUpsell
                    access={lockedAccess}
                    workspaceName={workspaceName}
                    scopes={scopes}
                    canManage={canManage}
                    onUpgrade={onUpgrade}
                  />
                )}
                <DictionaryAddField
                  // A read-only list's field names that list, though nothing can be added to it.
                  target={readOnlyTarget ? readOnlyTarget.target : addTarget}
                  targets={readOnlyTarget ? [readOnlyTarget] : addTargets}
                  disabled={readOnlyList}
                  onTargetChange={(target) => {
                    setPickedTarget({ list: openList, target, workspaceId });
                    rememberTarget(target);
                  }}
                  onAdd={addWords}
                  isInTarget={(word) =>
                    actions.wordsInTarget(addTarget).some((existing) => sameWord(existing, word))
                  }
                  isHiddenInTarget={(word) => actions.isHiddenInTarget(addTarget, word)}
                  onUnhide={(word) => actions.unhideInTarget(addTarget, word)}
                  onImport={() => setShowBulkImport(true)}
                  importMenu={
                    !readOnlyList && addTarget === "personal"
                      ? renderImportMenu(
                          <button
                            type="button"
                            aria-label={t("dictionary.importWords")}
                            className="flex h-6 shrink-0 items-center gap-1 rounded-[5px] px-1 text-primary/45 transition-colors hover:bg-text-primary/5 hover:text-primary/70"
                          >
                            <Upload size={13} />
                            <ChevronDown size={11} />
                          </button>,
                          "end"
                        )
                      : undefined
                  }
                  inputRef={addInputRef}
                />

                {/* ─── Bulk import ─── */}
                {showBulkImport && !readOnlyList && (
                  <div className="rounded-md border border-brand-solid/30 dark:border-brand-solid/40 px-3 pt-2.5 pb-2">
                    <Textarea
                      ref={bulkTextareaRef}
                      dir="auto"
                      autoFocus
                      value={bulkText}
                      onChange={(e) => setBulkText(e.target.value)}
                      placeholder={t("dictionary.importPlaceholder")}
                      rows={4}
                      className="input-inline min-h-[72px] resize-none border-0 shadow-none rounded-none bg-transparent p-0 text-xs text-primary placeholder:text-primary/45 hover:border-0 focus:border-0 focus:ring-0"
                    />
                    <div className="flex items-center justify-between pt-1.5">
                      <p className="text-xs text-primary/45">
                        {t("dictionary.separateWithCommas")}
                        {pendingImportCount > 0 && (
                          <span className="text-green">
                            {" • "}
                            {t("dictionary.wordsReady", { count: pendingImportCount })}
                          </span>
                        )}
                      </p>
                      <div className="flex items-center gap-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setBulkText("");
                            setShowBulkImport(false);
                          }}
                        >
                          {t("common.cancel")}
                        </Button>
                        <Button
                          size="sm"
                          onClick={() => void handleImport()}
                          disabled={pendingImportCount === 0 || importing}
                        >
                          {t("dictionary.shared.importTo", { list: listLabel(addTarget) })}
                        </Button>
                      </div>
                    </div>
                  </div>
                )}

                {/* ─── Agent name (always recognized) ─── */}
                {personalView && !listIsEmpty && (
                  <div className="flex items-center justify-between gap-3 rounded-lg border border-brand-solid/15 bg-brand-solid/3 px-4 py-2.5 dark:border-brand-solid/20 dark:bg-brand-solid/6">
                    <div className="flex items-center gap-2 min-w-0">
                      <Sparkles size={11} className="text-brand-solid/70 shrink-0" />
                      <span dir="auto" className="text-xs font-medium text-brand-solid truncate">
                        {agentName}
                      </span>
                    </div>
                    <span className="text-xs text-primary/45 shrink-0">
                      {t("dictionary.agentDefault")}
                    </span>
                  </div>
                )}

                {listCard}

                {selectionActive && (
                  <SelectionActionBar
                    count={selectedRows.length}
                    total={rows.length}
                    allShownSelected={selection.allShownSelected}
                    onSelectAll={selection.selectAll}
                    onClear={clearSelection}
                    onDelete={selectedPersonal.length > 0 ? deleteSelectedPersonal : undefined}
                    onShare={
                      canShare && selectedPersonal.length > 0
                        ? (anchor) =>
                            setShareRequest((current) =>
                              current
                                ? null
                                : {
                                    words: selectedPersonal.map((row) => row.word),
                                    anchor,
                                    scope: sharingScope,
                                  }
                            )
                        : undefined
                    }
                    shareOpen={liveShareRequest !== null}
                    onHide={selectedShared.length > 0 ? () => void hideSelected() : undefined}
                    hideBusy={hidingSelected}
                    onClearanceChange={setSelectionBarClearance}
                    onDeleteForEveryone={
                      selectedShared.length > 0
                        ? () => actions.requestDeleteForEveryone(selectedShared, clearSelection)
                        : undefined
                    }
                  />
                )}

                {/* ─── Auto-learn from corrections (Personal / All words views) ─── */}
                {personalView && autoLearn && (
                  <div
                    className={cn(
                      "flex items-center justify-between gap-4 rounded-lg border border-default/70 bg-surface-primary/50 px-4 py-2.5",
                      !autoPasteEnabled && !autoLearn.autoLearnCorrections && "opacity-60",
                      selectionActive && "mt-2"
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-medium text-primary">
                        {t("settingsPage.dictionary.autoLearnTitle")}
                      </p>
                      <p className="text-xs text-secondary/80 mt-0.5 leading-relaxed">
                        {autoPasteEnabled
                          ? t("settingsPage.dictionary.autoLearnDescription")
                          : t("settingsPage.general.dictation.autoLearnRequiresPaste")}
                      </p>
                    </div>
                    <Toggle
                      ariaLabel={t("settingsPage.dictionary.autoLearnTitle")}
                      checked={autoLearn.autoLearnCorrections}
                      disabled={!autoPasteEnabled && !autoLearn.autoLearnCorrections}
                      onChange={autoLearn.setAutoLearnCorrections}
                    />
                  </div>
                )}
              </>
            )}

            {/* ─── Provider notices ─── */}
            {remoteIgnoredNotice ? (
              <p className="text-xs text-primary/45 leading-relaxed">{remoteIgnoredNotice}</p>
            ) : localSherpaNotice ? (
              <p className="text-xs text-primary/45 leading-relaxed">{localSherpaNotice}</p>
            ) : (
              promptChars > WHISPER_DECODER_PROMPT_CHARS && (
                <p className="text-xs text-primary/45 leading-relaxed">
                  {t("dictionary.promptLimitNotice", { chars: promptChars })}
                </p>
              )
            )}
          </div>
        </div>
      </TabsContent>

      <TabsContent value="snippets" className="flex-1 min-h-0 mt-0 overflow-y-auto">
        <SnippetsView search={snippetSearch} createRequest={createSnippetRequest} />
      </TabsContent>

      <TabsContent value="transforms" className="flex-1 min-h-0 mt-0 overflow-y-auto">
        {tab === "transforms" && (
          <Suspense fallback={null}>
            <TransformsView
              onOpenCleanupSettings={() => onOpenCleanupSettings?.()}
              createRequest={createTransformRequest}
              onCreateRequestHandled={() => setCreateTransformRequest(0)}
            />
          </Suspense>
        )}
      </TabsContent>

      <TabsContent value="toneStyle" className="flex-1 min-h-0 mt-0 overflow-y-auto">
        {tab === "toneStyle" && (
          <Suspense fallback={null}>
            <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 py-5")}>
              <ToneStyleSection onOpenCleanupSettings={() => onOpenCleanupSettings?.()} />
            </div>
          </Suspense>
        )}
      </TabsContent>
    </Tabs>
  );
}
